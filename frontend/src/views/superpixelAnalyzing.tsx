
/**
 * Superpixel Training Workspace
 *
 * Responsibilities:
 * 1. Load prepared RGB and multispectral examples from a JSON manifest.
 * 2. Show one isolated superpixel at a time for human classification.
 * 3. Save and restore all review decisions, including uncertain samples.
 *
 * The manifest is generated from the real superpixel label raster by
 * ODM/testing-tools/prepare_training_samples.py. Train with ODM.vegetation_model.
 */

import { useMemo, useRef, useState, type ChangeEvent } from 'react';
import { invoke, isTauri } from '@tauri-apps/api/core';
import { chooseTiffFile } from '../lib/odmBridge';
import '../styling/superpixelAnalyzing.css';

// ==========================================================
// TYPES
// ==========================================================

const CLASS_OPTIONS = ['Grass', 'Clover', 'Mixture', 'Other', 'Uncertain'] as const;
type VegetationClass = typeof CLASS_OPTIONS[number];

type SuperpixelSample = {
  id: number;
  rgb: string;
  multispectral: string;
  pixels: number;
};

type TrainingManifest = {
  version: 1;
  source: string;
  multispectralDisplay: string;
  samples: SuperpixelSample[];
};

type SampleLabels = Record<number, VegetationClass>;

const LABEL_HEADER = 'run_id,raster_id,class_name';
const RUN_ID_PATTERN = /^[A-Za-z0-9._-]+$/;

// ==========================================================
// MANIFEST VALIDATION
// ==========================================================

function isTrainingManifest(value: unknown): value is TrainingManifest {
  if (typeof value !== 'object' || value === null) return false;

  const data = value as Partial<TrainingManifest>;

  return (
    data.version === 1 &&
    typeof data.source === 'string' &&
    typeof data.multispectralDisplay === 'string' &&
    Array.isArray(data.samples) &&
    data.samples.every(sample =>
      Number.isInteger(sample.id) &&
      sample.id > 0 &&
      Number.isFinite(sample.pixels) &&
      typeof sample.rgb === 'string' &&
      sample.rgb.startsWith('data:image/') &&
      typeof sample.multispectral === 'string' &&
      sample.multispectral.startsWith('data:image/')
    )
  );
}

// ==========================================================
// TRAINING WORKSPACE
// ==========================================================

export default function SuperpixelAnalyzing() {
  const [manifest, setManifest] = useState<TrainingManifest | null>(null);
  const [index, setIndex] = useState(0);
  const [labels, setLabels] = useState<SampleLabels>({});
  const [runId, setRunId] = useState('');
  const [labelsPath, setLabelsPath] = useState('');
  const labelsPicker = useRef<HTMLInputElement>(null);
  const [labelsDirty, setLabelsDirty] = useState(false);
  const [loadingFile, setLoadingFile] = useState(false);
  const validRunId = RUN_ID_PATTERN.test(runId.trim());
  const [error, setError] = useState('');
  const [onlyUnlabeled, setOnlyUnlabeled] = useState(false);
  const [actualSize, setActualSize] = useState(false);
  const [dimensions, setDimensions] = useState('');

  const [orthomosaicPaths, setOrthomosaicPaths] = useState({
    multispectral: '',
    rgb: '',
    labels: ''
});



  const samples = manifest?.samples ?? [];
  const activeSample = samples[index];
  const selectedClass = activeSample ? labels[activeSample.id] : undefined;

  const classCounts = useMemo(() => {
    const counts = { Grass: 0, Clover: 0, Mixture: 0, Other: 0, Uncertain: 0 };
    samples.forEach(sample => {
      const classification = labels[sample.id];
      if (classification) counts[classification]++;
    });
    return counts;
  }, [samples, labels]);

  const labeledCount = Object.values(classCounts).reduce((sum, count) => sum + count, 0);
  const trainingCount = labeledCount - classCounts.Uncertain;
  const remainingCount = samples.length - labeledCount;

  // ==========================================================
  // LOAD REAL SUPERPIXEL DATA
  // ==========================================================

  async function loadManifest(event: ChangeEvent<HTMLInputElement>) {
    const input = event.currentTarget;
    const file = input.files?.[0];
    if (!file) return;

    try {
      if (labelsDirty && !window.confirm('Replace the current samples and labels?')) return;
      setLoadingFile(true);
      const parsed: unknown = JSON.parse(await file.text());
      if (!isTrainingManifest(parsed)) {
        throw new Error('This JSON file is not a valid superpixel training manifest.');
      }

      const uniqueIds = new Set(parsed.samples.map(sample => sample.id));
      if (uniqueIds.size !== parsed.samples.length) {
        throw new Error('Duplicate superpixel IDs were found.');
      }

      setManifest(parsed);
      setLabels({});
      setRunId('');
      setLabelsPath('');
      setLabelsDirty(false);
      setIndex(0);
      setError('');
      setOnlyUnlabeled(false);
    } catch (problem) {
      setError(problem instanceof Error ? problem.message : String(problem));
    } finally {
      input.value = '';
      setLoadingFile(false);
    }
  }

  async function browseOrthomosaic(
    field: 'multispectral' | 'rgb' | 'labels'
  ) {
    try {
        const title = field === 'rgb'
            ? 'Select RGB Orthomosaic'
            : field === 'labels'
                ? 'Select Labels Orthomosaic'
                : 'Select Multispectral Orthomosaic';

        const path = await chooseTiffFile(title);

        if (path) {
            setOrthomosaicPaths(previous => ({
                ...previous,
                [field]: path
            }));

            setError('');
        }
    } catch (problem) {
        setError(
            problem instanceof Error
                ? problem.message
                : String(problem)
        );
    }
}

  // ==========================================================
  // CLASSIFICATION AND NAVIGATION
  // ==========================================================

  function navigate(direction: -1 | 1, unlabeledOnly = onlyUnlabeled) {
    if (!samples.length) return;

    let next = index + direction;
    while (next >= 0 && next < samples.length) {
      if (!unlabeledOnly || labels[samples[next].id] === undefined) {
        setIndex(next);
        return;
      }
      next += direction;
    }
  }

  function classify(value: VegetationClass) {
    if (!activeSample || !validRunId || loadingFile) return;

    setLabels(current => ({ ...current, [activeSample.id]: value }));
    setLabelsDirty(true);

    // Advance to the next unclassified region after each decision.
    const next = samples.findIndex((sample, sampleIndex) =>
      sampleIndex > index && labels[sample.id] === undefined
    );
    if (next >= 0) setIndex(next);
    else if (index < samples.length - 1) setIndex(index + 1);
  }

  function clearClassification() {
    if (!activeSample || loadingFile) return;
    setLabels(current => {
      const next = { ...current };
      delete next[activeSample.id];
      return next;
    });
    setLabelsDirty(true);
  }

  function saveLabels() {
    const id = runId.trim();

    if (!manifest || !validRunId || loadingFile) {
      setError('Enter a run ID using letters, numbers, dots, underscores, or hyphens.');
      return;
    }

    const rows = Object.entries(labels)
      .sort(([left], [right]) => Number(left) - Number(right))
      .map(([regionId, className]) => `${id},${regionId},${className}`);

    const csv = [LABEL_HEADER, ...rows].join('\r\n') + '\r\n';
    const url = URL.createObjectURL(new Blob([csv], { type: 'text/csv' }));
    const link = document.createElement('a');
    link.href = url;
    link.download = `${id}-labels.csv`;
    link.click();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
    setLabelsDirty(false);
    setError('');
  }

  async function loadLabels(file?: File) {
    const path = labelsPath.trim().replace(/^"(.*)"$/, '$1');
    if ((!file && !path) || !manifest || !validRunId || loadingFile) return;

    try {
      if (labelsDirty && !window.confirm('Replace the current labels with this file?')) return;
      setLoadingFile(true);
      let csv: string;
      if (file) {
        csv = await file.text();
      } else if (isTauri()) {
        csv = await invoke<string>('read_labels_csv', { path });
      } else {
        const response = await fetch('/local-labels', {
          method: 'POST', headers: { 'X-Labels-Request': '1' }, body: path,
        });
        if (!response.ok) throw new Error('Cannot read this local labels CSV. Check the path or use Browse.');
        csv = await response.text();
      }
      const lines = csv.replace(/^\uFEFF/, '').trimEnd().split(/\r?\n/);
      if (lines.shift() !== LABEL_HEADER) {
        throw new Error('Choose a labels CSV exported by this workspace.');
      }

      const sampleIds = new Set(manifest.samples.map(sample => sample.id));
      const restored: SampleLabels = {};
      for (const [index, line] of lines.entries()) {
        const fields = line.split(',');
        const [rowRunId, rawId, rawClass] = fields;
        const id = Number(rawId);
        const className = CLASS_OPTIONS.find(option => option === rawClass);
        if (
          fields.length !== 3 || rowRunId !== runId.trim() ||
          !/^[1-9]\d*$/.test(rawId) || !sampleIds.has(id) ||
          !className || Object.hasOwn(restored, id)
        ) {
          throw new Error(`Invalid label on CSV line ${index + 2}. Check the run ID, region ID, and class.`);
        }
        restored[id] = className;
      }
      setLabels(restored);
      if (file) setLabelsPath('');
      setLabelsDirty(false);
      setIndex(0);
      setError('');
    } catch (problem) {
      setError(problem instanceof Error ? problem.message : String(problem));
    } finally {
      setLoadingFile(false);
    }
  }

  // ==========================================================
  // RENDER JSX
  // ==========================================================

  return (
    <div className="training-page">

      <header className="training-heading">
        <div>
          <h1>Train AI Model</h1>
          <p>Review individual superpixels and assign the dominant vegetation class.</p>
        </div>
        <label className="training-file-button">
          Load training samples
          <input type="file" accept=".json,application/json" onChange={loadManifest} disabled={loadingFile} />
        </label>
      </header>


      <section className="training-file-section">
    <h2>Orthomosaic Selection</h2>
    <p>
        Select the multispectral and RGB orthomosaics that will be
        used for superpixel visualization and classification.
    </p>

    <div className="training-file-grid">
        <label>
            Multispectral Orthomosaic
            <span className="training-path-row">
                <input
                    type="text"
                    value={orthomosaicPaths.multispectral}
                    onChange={e =>
                        setOrthomosaicPaths(previous => ({
                            ...previous,
                            multispectral: e.target.value
                        }))
                    }
                    placeholder="Path to multispectral .tif"
                />
                <button
                    type="button"
                    onClick={() => browseOrthomosaic('multispectral')}
                >
                    Browse
                </button>
            </span>
        </label>

        <label>
            RGB Orthomosaic
            <span className="training-path-row">
                <input
                    type="text"
                    value={orthomosaicPaths.rgb}
                    onChange={e =>
                        setOrthomosaicPaths(previous => ({
                            ...previous,
                            rgb: e.target.value
                        }))
                    }
                    placeholder="Path to RGB .tif"
                />
                <button
                    type="button"
                    onClick={() => browseOrthomosaic('rgb')}
                >
                    Browse
                </button>
            </span>
        </label>
<label>
    Superpixel Labels
    <span className="training-path-row">
        <input
            type="text"
            value={orthomosaicPaths.labels}
            onChange={e =>
                setOrthomosaicPaths(previous => ({
                    ...previous,
                    labels: e.target.value
                }))
            }
            placeholder="Path to superpixel_labels.tif"
        />
        <button
            type="button"
            onClick={() => browseOrthomosaic('labels')}
        >
            Browse
        </button>
    </span>
</label>
    </div>
</section>

      {error && <p role="alert" className="training-error">{error}</p>}

      {!manifest ? (
        <section className="training-empty">
          <h2>No training samples loaded</h2>
          <p>
            Generate a training manifest from <code>superpixel_labels.tif</code>,
            the original full-resolution georeferenced RGB orthomosaic, and the multispectral
            orthomosaic. Then use <strong>Load training samples</strong> above.
          </p>
          <p>The interface uses real superpixel images; it does not generate example vegetation.</p>
        </section>
      ) : (
        <>
          <section className="training-file-section" aria-label="Label session">
            <div className="training-controls">
              <label>
                Segmentation run ID
                <input
                  value={runId}
                  disabled={labeledCount > 0 || loadingFile}
                  onChange={event => setRunId(event.target.value)}
                  placeholder="field-a-flight-01-seg-01"
                />
              </label>
              <button type="button" onClick={saveLabels} disabled={!validRunId || loadingFile}>
                Download labels CSV
              </button>
            </div>
            <form onSubmit={event => { event.preventDefault(); void loadLabels(); }}>
              <label htmlFor="labels-path">Restore labels CSV</label>
              <div className="training-path-row">
                <input id="labels-path" value={labelsPath} disabled={loadingFile}
                  placeholder="Paste the full path to your labels.csv"
                  onChange={event => setLabelsPath(event.target.value)} />
                <input hidden type="file" ref={labelsPicker} accept=".csv,text/csv"
                  onChange={event => {
                    const file = event.target.files?.[0];
                    event.target.value = '';
                    if (file) void loadLabels(file);
                  }} />
                <button type="button" disabled={!validRunId || loadingFile}
                  onClick={() => labelsPicker.current?.click()}>Browse</button>
                <button type="submit" disabled={!validRunId || loadingFile || !labelsPath.trim()}>Restore</button>
              </div>
            </form>
          </section>
          <section className="training-summary" aria-label="Training progress">
            <div><span>Samples</span><strong>{samples.length}</strong></div>
            <div><span>Reviewed</span><strong>{labeledCount}</strong></div>
            <div><span>Remaining</span><strong>{remainingCount}</strong></div>
            <div><span>Grass</span><strong>{classCounts.Grass}</strong></div>
            <div><span>Clover</span><strong>{classCounts.Clover}</strong></div>
            <div><span>Mixture</span><strong>{classCounts.Mixture}</strong></div>
            <div><span>Other</span><strong>{classCounts.Other}</strong></div>
            <div><span>Uncertain</span><strong>{classCounts.Uncertain}</strong></div>
            <div><span>Usable for training</span><strong>{trainingCount}</strong></div>
          </section>

          <div className="training-workspace">

            <section className="training-classifier" aria-label="Current superpixel">
              <div className="training-section-heading">
                <div>
                  <h2>Superpixel {activeSample?.id ?? '—'}</h2>
                  <span>{samples.length ? `${index + 1} of ${samples.length}` : 'No valid samples'}</span>
                </div>
                {selectedClass && <span className="training-current">Labeled: {selectedClass}</span>}
              </div>

              {activeSample ? (
                <>
                  <div key={activeSample.rgb.slice(0, 64) + activeSample.id}
                    className={`training-main-preview${actualSize ? ' actual-size' : ''}`}>
                    <img src={activeSample.rgb} alt={`Isolated RGB image of superpixel ${activeSample.id}`}
                      onLoad={({ currentTarget }) => setDimensions(`${currentTarget.naturalWidth} × ${currentTarget.naturalHeight}`)} />
                  </div>
                  <div className="training-controls">
                    <span>RGB crop {dimensions} px</span>
                    <button type="button" aria-pressed={actualSize} onClick={() => setActualSize(!actualSize)}>
                      {actualSize ? 'Fit preview' : 'Actual size (100%)'}
                    </button>
                  </div>
                  <p className="training-help">What is this superpixel mostly made of?</p>
                  <div className="training-class-buttons">
                    {CLASS_OPTIONS.map(option => (
                      <button
                        key={option}
                        type="button"
                        className={selectedClass === option ? 'selected' : ''}
                        aria-pressed={selectedClass === option}
                        disabled={!validRunId || loadingFile}
                        onClick={() => classify(option)}
                      >
                        {option === 'Uncertain' ? 'Uncertain / Skip' : option}
                      </button>
                    ))}
                  </div>
                  <div className="training-controls">
                    <button type="button" disabled={index === 0} onClick={() => navigate(-1)}>Previous</button>
                    <button type="button" disabled={index === samples.length - 1} onClick={() => navigate(1)}>Next</button>
                    <button type="button" disabled={!selectedClass || loadingFile} onClick={clearClassification}>Clear label</button>
                    <label>
                      <input type="checkbox" checked={onlyUnlabeled} onChange={e => setOnlyUnlabeled(e.target.checked)} />
                      Navigate unlabeled only
                    </label>
                  </div>
                  <p className="training-footnote">Area: {activeSample.pixels.toLocaleString()} raster pixels. Superpixel ID: {activeSample.id}.</p>
                </>
              ) : <p>No valid superpixel samples were found in this manifest.</p>}
            </section>

            <aside className="training-examples" aria-label="Matching image previews">
              <div className="training-section-heading"><h2>Reference views</h2></div>
              <div className="training-example">
                <h3>RGB</h3>
                <p>Natural-color view of the selected superpixel</p>
                {activeSample && <img src={activeSample.rgb} alt={`RGB preview ${activeSample.id}`} />}
              </div>
              <div className="training-example">
                <h3>Multispectral</h3>
                <p>{manifest.multispectralDisplay}</p>
                {activeSample && <img src={activeSample.multispectral} alt={`Multispectral false-color preview ${activeSample.id}`} />}
              </div>
              <p className="training-footnote">Both previews show the same label mask and geographic region. Multispectral is a visualization, not raw spectral values.</p>
            </aside>
          </div>
          <footer className="training-footer">
            <div className="training-progress-bar" role="progressbar" aria-label="Labeling progress" aria-valuenow={labeledCount} aria-valuemin={0} aria-valuemax={samples.length || 1}>
              <div style={{ width: `${samples.length ? (100 * labeledCount) / samples.length : 0}%` }} />
            </div>
            {labelsDirty && <p>Download the labels CSV to keep your latest changes.</p>}
          </footer>
        </>
      )}
    </div>
  );
}




