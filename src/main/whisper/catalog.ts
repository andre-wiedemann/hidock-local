// Static catalog of whisper.cpp ggml models we surface in the UI.
//
// All sizes are approximate (taken from Hugging Face headers); the download
// manager uses the actual Content-Length header at fetch time. Sizes here
// drive the "before download" UI only.
//
// Reference: https://huggingface.co/ggerganov/whisper.cpp

export interface ModelCatalogEntry {
  /** Canonical name passed to whisper-cli (-m models/ggml-<name>.bin). */
  name: string;
  /** SHA-256 of the file at MODEL_REVISION, as published by Hugging Face. */
  sha256: string;
  /** UI label. */
  displayName: string;
  /** Approximate size in bytes for pre-download UI. */
  sizeBytes: number;
  /** Recommended use-case tagline. */
  recommendation: string;
}

const MIB = 1024 * 1024;

// Pinned so an upstream re-upload can't invalidate the checksums below.
const MODEL_REVISION = '5359861c739e955e79d9a303bcbc70fb988958b1';

export const MODEL_CATALOG: ReadonlyArray<ModelCatalogEntry> = [
  {
    name: 'tiny.en',
    sha256: '921e4cf8686fdd993dcd081a5da5b6c365bfde1162e72b08d75ac75289920b1f',
    displayName: 'Tiny · English',
    sizeBytes: 75 * MIB,
    recommendation: 'Quick checks. Low accuracy on accented speech.'
  },
  {
    name: 'tiny',
    sha256: 'be07e048e1e599ad46341c8d2a135645097a538221678b7acdd1b1919c6e1b21',
    displayName: 'Tiny · Multilingual',
    sizeBytes: 75 * MIB,
    recommendation: 'Quick checks. Multilingual but small.'
  },
  {
    name: 'base.en',
    sha256: 'a03779c86df3323075f5e796cb2ce5029f00ec8869eee3fdfb897afe36c6d002',
    displayName: 'Base · English',
    sizeBytes: 142 * MIB,
    recommendation: 'Balanced default for English voice memos.'
  },
  {
    name: 'base',
    sha256: '60ed5bc3dd14eea856493d334349b405782ddcaf0028d4b5df4088345fba2efe',
    displayName: 'Base · Multilingual',
    sizeBytes: 142 * MIB,
    recommendation: 'Balanced default if you record in multiple languages.'
  },
  {
    name: 'small.en',
    sha256: 'c6138d6d58ecc8322097e0f987c32f1be8bb0a18532a3f88f734d1bbf9c41e5d',
    displayName: 'Small · English',
    sizeBytes: 466 * MIB,
    recommendation: 'Better accuracy on noisy or fast speech.'
  },
  {
    name: 'small',
    sha256: '1be3a9b2063867b937e64e2ec7483364a79917e157fa98c5d94b5c1fffea987b',
    displayName: 'Small · Multilingual',
    sizeBytes: 466 * MIB,
    recommendation: 'Better accuracy multilingual.'
  },
  // large-v3-turbo-q5_0 is intentionally omitted — produces empty
  // transcriptions with whisper.cpp v1.7.4 (decoder reports 0 runs even
  // on clean test audio). Re-add when we bump the bundled whisper.cpp
  // version, or after verifying a re-quantized model works.
  {
    name: 'medium.en',
    sha256: 'cc37e93478338ec7700281a7ac30a10128929eb8f427dda2e865faa8f6da4356',
    displayName: 'Medium · English',
    sizeBytes: 1500 * MIB,
    recommendation: 'High quality. Slow on CPU; reasonable on Metal/CUDA.'
  },
  {
    name: 'large-v3-turbo',
    sha256: '1fc70f774d38eb169993ac391eea357ef47c88757ef72ee5943879b7e8e2bc69',
    displayName: 'Large v3 turbo',
    sizeBytes: 1500 * MIB,
    recommendation: 'Faster than large-v3 with similar accuracy.'
  },
  {
    name: 'large-v3',
    sha256: '64d182b440b98d5203c4f9bd541544d84c605196c4f7b845dfa11fb23594d1e2',
    displayName: 'Large v3',
    sizeBytes: 2900 * MIB,
    recommendation: 'Best multilingual accuracy. Slow without GPU.'
  }
];

/** Hugging Face URL for a given model name. */
export function modelUrl(name: string): string {
  return `https://huggingface.co/ggerganov/whisper.cpp/resolve/${MODEL_REVISION}/ggml-${name}.bin`;
}

export function findEntry(name: string): ModelCatalogEntry | undefined {
  return MODEL_CATALOG.find((m) => m.name === name);
}
