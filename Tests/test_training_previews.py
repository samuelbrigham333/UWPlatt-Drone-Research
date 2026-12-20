import base64
import json
import runpy
import unittest
from io import BytesIO
from pathlib import Path
from tempfile import TemporaryDirectory

import numpy as np
import rasterio
from PIL import Image
from rasterio.transform import from_origin


build_manifest = runpy.run_path(str(
    Path(__file__).resolve().parents[1] / "ODM/testing-tools/prepare_training_samples.py"
))["build_manifest"]


class TrainingPreviews(unittest.TestCase):
    def test_native_rgb_and_aligned_rgb(self):
        with TemporaryDirectory() as folder:
            root = Path(folder)

            def write(name, data, scale):
                path = root / name
                bands, height, width = data.shape
                with rasterio.open(path, "w", driver="GTiff", count=bands,
                                   width=width, height=height, dtype=data.dtype,
                                   crs="EPSG:32615", transform=from_origin(500000, 4800000, scale, scale)) as dst:
                    dst.write(data)
                return path

            ids = np.zeros((4, 4), dtype=np.uint16)
            ids[1:3, 1:3] = [[7, 7], [7, 0]]
            labels = write("labels.tif", ids[None], 128)
            ms = write("ms.tif", np.ones((3, 4, 4), dtype=np.uint8), 128)
            output = root / "samples.json"
            for factor in (1, 128):
                side = 4 * factor
                data = np.arange(3 * side * side).reshape(3, side, side).astype(np.uint8)
                rgb = write("rgb.tif", data, 128 / factor)
                build_manifest(labels, rgb, ms, output)
                sample, = json.loads(output.read_text())["samples"]
                self.assertEqual((sample["id"], sample["pixels"]), (7, 3))
                png = base64.b64decode(sample["rgb"].split(",")[1])
                preview = np.asarray(Image.open(BytesIO(png)))
                crop = data[:, factor:3*factor, factor:3*factor]
                np.testing.assert_array_equal(preview[:, :, :3], np.moveaxis(crop, 0, -1))
                expected = np.kron([[255, 255], [255, 0]], np.ones((factor, factor)))
                np.testing.assert_array_equal(preview[:, :, 3], expected)
