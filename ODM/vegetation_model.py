"""Train, evaluate, and apply the superpixel vegetation classifier."""

import argparse
import json
from pathlib import Path
from tempfile import TemporaryDirectory

import joblib
import numpy as np
import pandas as pd
import rasterio
from sklearn.ensemble import RandomForestClassifier
from sklearn.impute import SimpleImputer
from sklearn.metrics import classification_report, confusion_matrix
from sklearn.pipeline import Pipeline


CLASS_CODES = {"Grass": 1, "Clover": 2, "Other": 3, "Mixture": 4}
CLASSES = list(CLASS_CODES)
NON_PREDICTORS = {
    "raster_id", "region_id", "run_id", "class_name", "tile",
    "crop_col", "crop_row", "crop_width", "crop_height",
}


def read_regions(path, *, labels=False):
    """Read a CSV keyed by a unique, positive raster ID."""
    table = pd.read_csv(
        path, dtype={"raster_id": "string", "run_id": "string"}, keep_default_na=not labels
    )
    if "raster_id" not in table or table.empty:
        raise ValueError(f"{path} must contain rows with a raster_id column.")
    ids = table["raster_id"]
    if not ids.str.fullmatch(r"[1-9][0-9]*").fillna(False).all():
        raise ValueError(f"{path} contains an invalid raster_id.")
    table["raster_id"] = ids.astype("int64")
    if table["raster_id"].duplicated().any():
        raise ValueError(f"{path} contains duplicate raster IDs.")
    return table


def feature_matrix(table, columns):
    missing = set(columns) - set(table.columns)
    if missing:
        raise ValueError(f"Missing feature columns: {sorted(missing)}")
    return table[columns].apply(pd.to_numeric, errors="raise").replace(
        [np.inf, -np.inf], np.nan
    )


def labeled_run(run, base, columns):
    regions = read_regions(base / run["features"])
    labels = read_regions(base / run["labels"], labels=True)
    if not {"run_id", "class_name"}.issubset(labels.columns):
        raise ValueError(f"{run['labels']} must contain run_id and class_name.")
    if not labels["run_id"].astype("string").eq(run["run_id"]).fillna(False).all():
        raise ValueError(f"{run['labels']} does not match run {run['run_id']}.")
    # Keep uncertain decisions in the review CSV but out of both model splits.
    labels = labels.loc[labels["class_name"] != "Uncertain"].copy()
    if labels.empty:
        raise ValueError(f"{run['labels']} contains no usable training labels.")
    if not labels["class_name"].isin(CLASSES).all():
        raise ValueError(f"{run['labels']} contains an unknown vegetation class.")

    predictors = feature_matrix(regions, columns)
    predictors.insert(0, "raster_id", regions["raster_id"])
    joined = labels[["raster_id", "class_name"]].merge(
        predictors, on="raster_id", how="left", validate="one_to_one", indicator=True
    )
    unmatched = joined.loc[joined["_merge"] != "both", "raster_id"]
    if not unmatched.empty:
        raise ValueError(f"Run {run['run_id']} has labels without features: {unmatched.head().tolist()}")
    return joined


def require_distinct_outputs(inputs, outputs):
    resolved_inputs = {path.resolve() for path in inputs}
    resolved_outputs = {path.resolve() for path in outputs}
    if len(resolved_outputs) != len(outputs) or resolved_inputs & resolved_outputs:
        raise ValueError("Use distinct output paths that do not overwrite inputs.")


def train(config_path, model_path, report_path):
    config = json.loads(config_path.read_text(encoding="utf-8"))
    columns = config["feature_columns"]
    if (
        not isinstance(columns, list) or not columns
        or any(not isinstance(name, str) or not name for name in columns)
        or len(set(columns)) != len(columns)
        or NON_PREDICTORS.intersection(columns)
    ):
        raise ValueError("Choose unique numeric feature columns, excluding IDs and metadata.")

    runs = config["runs"]
    run_ids = [run["run_id"] for run in runs]
    if len(set(run_ids)) != len(run_ids):
        raise ValueError("Each segmentation run must appear once.")

    test_groups = set(config["test_groups"])
    groups = {run["group"] for run in runs}
    if not test_groups or not test_groups < groups:
        raise ValueError("Choose existing test groups and leave at least one training group.")

    base = config_path.parent
    data_paths = [base / run[key] for run in runs for key in ("features", "labels")]
    require_distinct_outputs([config_path, *data_paths], [model_path, report_path])
    training_parts = []
    testing_parts = []
    for run in runs:
        destination = testing_parts if run["group"] in test_groups else training_parts
        destination.append(labeled_run(run, base, columns))

    training = pd.concat(training_parts, ignore_index=True)
    testing = pd.concat(testing_parts, ignore_index=True)
    missing_classes = set(CLASSES) - set(training["class_name"])
    if missing_classes:
        raise ValueError(f"Training data is missing classes: {sorted(missing_classes)}")
    x_train = training[columns]
    empty = x_train.columns[x_train.isna().all()].tolist()
    if empty:
        raise ValueError(f"Training features with no usable values: {empty}")

    model = Pipeline([
        ("imputer", SimpleImputer(strategy="median")),
        ("classifier", RandomForestClassifier(
            n_estimators=300, class_weight="balanced", random_state=42, n_jobs=-1
        )),
    ])
    model.fit(x_train, training["class_name"])
    predicted = model.predict(testing[columns])
    expected = testing["class_name"]
    report = {
        "class_order": CLASSES,
        "train_groups": sorted(groups - test_groups),
        "test_groups": sorted(test_groups),
        "training_class_counts": training["class_name"].value_counts().to_dict(),
        "test_class_counts": expected.value_counts().to_dict(),
        "metrics": classification_report(
            expected, predicted, labels=CLASSES, output_dict=True, zero_division=0
        ),
        "confusion_matrix": confusion_matrix(expected, predicted, labels=CLASSES).tolist(),
    }
    artifact = {
        "format_version": 1,
        "feature_columns": columns,
        "class_codes": CLASS_CODES,
        "pipeline": model,
        "train_run_ids": [run["run_id"] for run in runs if run["group"] not in test_groups],
    }
    model_path.parent.mkdir(parents=True, exist_ok=True)
    report_path.parent.mkdir(parents=True, exist_ok=True)
    with TemporaryDirectory(dir=model_path.parent) as model_dir, TemporaryDirectory(
        dir=report_path.parent
    ) as report_dir:
        staged_model = Path(model_dir) / model_path.name
        staged_report = Path(report_dir) / report_path.name
        joblib.dump(artifact, staged_model)
        staged_report.write_text(json.dumps(report, indent=2) + "\n", encoding="utf-8")
        staged_model.replace(model_path)
        staged_report.replace(report_path)


def write_class_map(labels_path, output_path, region_ids, codes):
    """Map each region ID to its predicted class while preserving the raster grid."""
    order = np.argsort(region_ids)
    region_ids = region_ids[order]
    codes = codes[order]
    seen = np.zeros(region_ids.size, dtype=bool)

    with rasterio.open(labels_path) as source:
        if source.count != 1 or not np.issubdtype(source.dtypes[0], np.integer):
            raise ValueError("Expected a single-band integer superpixel label raster.")
        profile = source.profile.copy()
        profile.update(driver="GTiff", dtype="uint8", nodata=0)
        with rasterio.open(output_path, "w", **profile) as output:
            for _, window in source.block_windows(1):
                labels = source.read(1, window=window, masked=True)
                valid = ~np.ma.getmaskarray(labels) & (labels.data > 0)
                values = labels.data[valid]
                positions = np.searchsorted(region_ids, values)
                if np.any(positions == region_ids.size) or np.any(region_ids[positions] != values):
                    raise ValueError("The label raster contains region IDs without predictions.")
                seen[positions] = True
                block = np.zeros(labels.shape, dtype=np.uint8)
                block[valid] = codes[positions]
                output.write(block, 1, window=window)

            if not seen.all():
                missing = region_ids[~seen][:5].tolist()
                raise ValueError(f"Predicted region IDs absent from the label raster: {missing}")
            output.update_tags(class_codes=json.dumps(CLASS_CODES))


def predict(model_path, features_path, labels_path, csv_path, map_path):
    require_distinct_outputs([model_path, features_path, labels_path], [csv_path, map_path])
    artifact = joblib.load(model_path)
    if artifact.get("format_version") != 1 or artifact.get("class_codes") != CLASS_CODES:
        raise ValueError("Unsupported vegetation model format.")
    regions = read_regions(features_path)
    matrix = feature_matrix(regions, artifact["feature_columns"])
    classes = artifact["pipeline"].predict(matrix)
    codes = np.array([CLASS_CODES[name] for name in classes], dtype=np.uint8)

    map_path.parent.mkdir(parents=True, exist_ok=True)
    csv_path.parent.mkdir(parents=True, exist_ok=True)
    with TemporaryDirectory(dir=map_path.parent) as map_dir, TemporaryDirectory(
        dir=csv_path.parent
    ) as csv_dir:
        staged_map = Path(map_dir) / map_path.name
        staged_csv = Path(csv_dir) / csv_path.name
        write_class_map(labels_path, staged_map, regions["raster_id"].to_numpy(), codes)
        pd.DataFrame({
            "raster_id": regions["raster_id"], "class_name": classes, "class_code": codes,
        }).to_csv(staged_csv, index=False)
        staged_map.replace(map_path)
        staged_csv.replace(csv_path)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="command", required=True)

    training = commands.add_parser("train")
    training.add_argument("--config", type=Path, required=True)
    training.add_argument("--model", type=Path, required=True)
    training.add_argument("--report", type=Path, required=True)

    prediction = commands.add_parser("predict")
    prediction.add_argument("--model", type=Path, required=True, help="A trusted local model file.")
    prediction.add_argument("--features", type=Path, required=True)
    prediction.add_argument("--labels", type=Path, required=True, help="Superpixel label GeoTIFF.")
    prediction.add_argument("--csv", type=Path, required=True)
    prediction.add_argument("--map", type=Path, required=True)

    args = parser.parse_args()
    try:
        if args.command == "train":
            train(args.config, args.model, args.report)
        else:
            predict(args.model, args.features, args.labels, args.csv, args.map)
    except (ValueError, OSError, KeyError, rasterio.errors.RasterioError) as error:
        parser.exit(1, f"Error: {error}\n")


if __name__ == "__main__":
    main()
