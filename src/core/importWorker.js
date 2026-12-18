import { parseAudioFileTags } from '../audio/tags.js';

/**
 * ODINE — Background Audio Metadata Worker
 * Runs binary tag parsing (ID3v2, FLAC, M4A, SYLT/USLT) off the Main Thread
 * so importing hundreds of songs keeps the UI silky-smooth at 60fps.
 * Uses zero Audio() elements and zero full-file reads.
 */

self.onmessage = async (event) => {
  const { id, file } = event.data || {};
  if (!file) {
    self.postMessage({ id, tags: {} });
    return;
  }

  try {
    const tags = await parseAudioFileTags(file);
    self.postMessage({ id, tags: tags || {} });
  } catch {
    self.postMessage({ id, tags: {} });
  }
};
