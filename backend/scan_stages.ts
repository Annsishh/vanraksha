// No imports: shared by the worker and the browser bundle.

/** Pipeline stages reported live to the UI (Server-Sent Events), in order. */
export const SCAN_STAGES = [
  'Finding the clearest Sentinel-2 passes',
  'YOLOv11 segmentation',
  'Spectral change + accuracy filters',
  'Pass-to-pass and radar change',
  'Context, legal check and scoring',
] as const;
