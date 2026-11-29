import base64
import csv
from io import BytesIO

import numpy as np
import rasterio
from PIL import Image
from rasterio.windows import Window


def read_superpixel_id(labels_path, row: int, col: int) -> int | None:
    """Reads the superpixel ID from the labels raster at the specified row and column."""
    with rasterio.open(labels_path) as src:
        if not (0 <= row < src.height and 0 <= col < src.width):
            raise ValueError(
                f"Row {row} or column {col} is out of bounds for raster "
                f"with dimensions ({src.height}, {src.width})."
            )
        window = Window(col, row, 1, 1)
        data = src.read(1, window=window)
        region_id = int(data[0, 0])  # Extract the single pixel value and convert to int

        if region_id == 0 or region_id == src.nodata:
            return None

        return region_id


def read_region_features(csv_path, raster_id: int) -> dict[str, str]:
    """Return the feature row for a superpixel's raster ID."""
    with open(csv_path, mode="r", newline="", encoding="utf-8") as csvfile:
        reader = csv.DictReader(csvfile)

        fieldnames = reader.fieldnames
        if fieldnames is None or "raster_id" not in fieldnames:
            raise ValueError(f"CSV file {csv_path} does not contain a 'raster_id' column.")

        target_id = str(raster_id)
        for row in reader:
            current_id = row["raster_id"].strip()
            if current_id == target_id:
                return row

        raise LookupError(f"No feature row found for raster ID {raster_id}")


def inspect_superpixel(labels_path, csv_path, row: int, col: int) -> dict[str, str] | None:
    """Return the clicked region's features, or None for background."""
    raster_id = read_superpixel_id(labels_path, row, col)

    if raster_id is None:
        return None

    return read_region_features(csv_path, raster_id)


def render_superpixel_crop(
    rgb: np.ndarray, labels: np.ndarray, raster_id: int
) -> Image.Image:
    """Make an RGBA image showing the selected region inside a crop."""
    mask = labels == raster_id
    alpha = mask.astype(np.uint8)
    alpha = alpha * 255

    rgb_pixels = np.moveaxis(rgb, 0, -1)
    rgba_pixels = np.dstack((rgb_pixels, alpha))
    return Image.fromarray(rgba_pixels)


def window_for_mask(
    mask: np.ndarray, *, row_offset: int = 0, col_offset: int = 0
) -> Window:
    """Return the smallest raster window containing the True cells."""
    rows, cols = np.nonzero(mask)

    if rows.size == 0:
        raise ValueError("Mask has no selected pixels")

    top = int(rows.min())
    left = int(cols.min())
    width = int(cols.max()) - left + 1
    height = int(rows.max()) - top + 1

    return Window(col_offset + left, row_offset + top, width, height)


def read_superpixel_crop(
    labels_path, rgb_path, window: Window, raster_id: int
) -> Image.Image:
    """Read and render one superpixel from matching raster windows."""
    with rasterio.open(labels_path) as labels_src:
        label_pixels = labels_src.read(1, window=window)

    with rasterio.open(rgb_path) as rgb_src:
        rgb_pixels = rgb_src.read([1, 2, 3], window=window)

    return render_superpixel_crop(rgb_pixels, label_pixels, raster_id)


def window_from_features(features):
    required_fields = ("crop_col", "crop_row", "crop_width", "crop_height")

    for field in required_fields:
        if field not in features:
            raise ValueError(f"Missing required field: {field}")

    col = int(features["crop_col"])
    row = int(features["crop_row"])
    width = int(features["crop_width"])
    height = int(features["crop_height"])

    if col < 0 or row < 0 or width <= 0 or height <= 0:
        raise ValueError(
            "Crop column and row must be nonnegative, "
            "and width and height must be positive"
        )

    return Window(col, row, width, height)


def inspect_superpixel_with_crop(
    labels_path,
    rgb_path,
    csv_path,
    row: int,
    col: int,
) -> tuple[dict[str, str], Image.Image] | None:
    """Return the clicked region's features and crop, or None for background."""
    features = inspect_superpixel(labels_path, csv_path, row, col)
    if features is None:
        return None

    window = window_from_features(features)
    raster_id = int(features["raster_id"])
    crop = read_superpixel_crop(labels_path, rgb_path, window, raster_id)
    return features, crop


def crop_to_data_url(crop: Image.Image) -> str:
    """Encode a crop as a PNG data URL for the UI."""
    buf = BytesIO()
    crop.save(buf, format="PNG")
    png_bytes = buf.getvalue()
    encoded_bytes = base64.b64encode(png_bytes)
    encoded_text = encoded_bytes.decode("ascii")
    return "data:image/png;base64," + encoded_text


def build_superpixel_response(labels_path, rgb_path, csv_path, row, col):
    result = inspect_superpixel_with_crop(labels_path, rgb_path, csv_path, row, col)

    if result is None:
        return None

    features, crop = result

    return {
        "features": features,
        "cropDataUrl": crop_to_data_url(crop),
    }
