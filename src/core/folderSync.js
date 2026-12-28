import { db } from "../storage/db.js";
import { store } from "./store.js";
import { t } from "../i18n/index.js";
import { showToast } from "../ui/toast.js";

/**
 * Removes deleted/moved track IDs (detected during folder sync) from
 * reactive store state and persisted metadata/playlists.
 */
export function pruneRemovedTracksFromState(removedIds) {
  if (!removedIds || !removedIds.length) return;
  const rmSet = new Set(removedIds);
  const currentTracks = store.get("tracks") || [];
  store.set(
    "tracks",
    currentTracks.filter((tr) => !rmSet.has(tr.id)),
  );
  const favs = store.get("favorites");
  if (favs instanceof Set) {
    let changed = false;
    removedIds.forEach((id) => {
      if (favs.delete(id)) changed = true;
    });
    if (changed) {
      store.set("favorites", new Set(favs));
      db.setMeta("favorites", Array.from(favs)).catch(() => {});
    }
  }
  const queue = store.get("queue") || [];
  if (queue.some((id) => rmSet.has(id))) {
    store.set(
      "queue",
      queue.filter((id) => !rmSet.has(id)),
    );
  }
  const recentIds = store.get("recentIds") || [];
  if (recentIds.some((id) => rmSet.has(id))) {
    const nextRecent = recentIds.filter((id) => !rmSet.has(id));
    store.set("recentIds", nextRecent);
    db.setMeta("recentIds", nextRecent).catch(() => {});
  }
  const playlists = store.get("playlists") || [];
  let plChanged = false;
  const nextPlaylists = playlists.map((pl) => {
    if (!pl?.trackIds?.some((id) => rmSet.has(id))) return pl;
    plChanged = true;
    const updated = {
      ...pl,
      trackIds: pl.trackIds.filter((id) => !rmSet.has(id)),
    };
    db.savePlaylist(updated).catch(() => {});
    return updated;
  });
  if (plChanged) store.set("playlists", nextPlaylists);
}

/**
 * Displays a single concise localized toast summarizing a folder sync result.
 */
export function showSyncResultToast(imported, removed) {
  if (imported > 0 && removed > 0) {
    showToast(t("folders.syncDoneNewAndRemoved", { count: imported, removed }));
  } else if (imported > 0) {
    showToast(t("folders.syncDoneNew", { count: imported }));
  } else if (removed > 0) {
    showToast(t("folders.syncDoneRemoved", { removed }));
  } else {
    showToast(t("folders.syncDoneUpToDate"));
  }
}
