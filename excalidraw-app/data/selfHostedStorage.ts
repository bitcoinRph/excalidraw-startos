// Self-hosted drop-in for ./firebase: the same exports, backed by the
// service's own storage (/api/rooms, /api/files) instead of Google Firebase.
// The Vite build swaps it in for ./firebase when
// VITE_APP_STORAGE_BACKEND=self-hosted (see vite-self-hosted.mts).
//
// As with Firebase, the server only ever sees ciphertext: scenes and files
// are encrypted here with the room / share-link key, which stays in the URL
// fragment. Firestore transactions become optimistic concurrency on the room
// document (If-Match / If-None-Match, retried on conflict).
import { reconcileElements } from "@excalidraw/excalidraw";
import { MIME_TYPES, toBrandedType } from "@excalidraw/common";
import { decompressData } from "@excalidraw/excalidraw/data/encode";
import {
  encryptData,
  decryptData,
} from "@excalidraw/excalidraw/data/encryption";
import { restoreElements } from "@excalidraw/excalidraw/data/restore";
import { getSceneVersion } from "@excalidraw/element";

import type { RemoteExcalidrawElement } from "@excalidraw/excalidraw/data/reconcile";
import type {
  ExcalidrawElement,
  FileId,
  OrderedExcalidrawElement,
} from "@excalidraw/element/types";
import type {
  AppState,
  BinaryFileData,
  BinaryFileMetadata,
  DataURL,
} from "@excalidraw/excalidraw/types";

import { getSyncableElements } from "./syncable";

import type Portal from "../collab/Portal";
import type { Socket } from "socket.io-client";
import type { SyncableExcalidrawElement } from "./syncable";

const API_BASE = "/api";
const MAX_SAVE_ATTEMPTS = 5;

type StoredScene = {
  sceneVersion: number;
  iv: string;
  ciphertext: string;
};

const toBase64 = (bytes: Uint8Array) => {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(binary);
};

const fromBase64 = (base64: string) => {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
};

const roomUrl = (roomId: string) =>
  `${API_BASE}/rooms/${encodeURIComponent(roomId)}`;

// prefix is "/files/rooms/<roomId>" or "/files/shareLinks/<id>"
const fileUrl = (prefix: string, id: FileId) =>
  `${API_BASE}/${prefix.replace(/^\/+/, "")}/${encodeURIComponent(id)}`;

const encryptElements = async (
  key: string,
  elements: readonly ExcalidrawElement[],
): Promise<StoredScene> => {
  const encoded = new TextEncoder().encode(JSON.stringify(elements));
  const { encryptedBuffer, iv } = await encryptData(key, encoded);
  return {
    sceneVersion: getSceneVersion(elements),
    iv: toBase64(iv),
    ciphertext: toBase64(new Uint8Array(encryptedBuffer)),
  };
};

const decryptElements = async (
  data: StoredScene,
  roomKey: string,
): Promise<readonly ExcalidrawElement[]> => {
  const decrypted = await decryptData(
    fromBase64(data.iv) as Uint8Array<ArrayBuffer>,
    fromBase64(data.ciphertext) as Uint8Array<ArrayBuffer>,
    roomKey,
  );
  return JSON.parse(new TextDecoder("utf-8").decode(new Uint8Array(decrypted)));
};

const fetchRoom = async (
  roomId: string,
): Promise<{ scene: StoredScene; etag: string } | null> => {
  const response = await fetch(roomUrl(roomId), { cache: "no-store" });
  if (response.status === 404) {
    return null;
  }
  if (!response.ok) {
    throw new Error(`loading the room failed (${response.status})`);
  }
  return {
    scene: (await response.json()) as StoredScene,
    etag: response.headers.get("etag") ?? "",
  };
};

class SceneVersionCache {
  private static cache = new WeakMap<Socket, number>();
  static get = (socket: Socket) => SceneVersionCache.cache.get(socket);
  static set = (
    socket: Socket,
    elements: readonly SyncableExcalidrawElement[],
  ) => {
    SceneVersionCache.cache.set(socket, getSceneVersion(elements));
  };
}

// names kept from ./firebase so call sites need no changes
// -----------------------------------------------------------------------------

export const uploadBytesToFirebase = async (
  _path: string,
  _data: Blob | Uint8Array,
  _metadata?: unknown,
): Promise<never> => {
  throw new Error(
    "Excalidraw+ export is not available on a self-hosted server",
  );
};

export const isSavedToFirebase = (
  portal: Portal,
  elements: readonly ExcalidrawElement[],
): boolean => {
  if (portal.socket && portal.roomId && portal.roomKey) {
    return SceneVersionCache.get(portal.socket) === getSceneVersion(elements);
  }
  return true;
};

export const saveFilesToFirebase = async ({
  prefix,
  files,
}: {
  prefix: string;
  files: { id: FileId; buffer: Uint8Array }[];
}) => {
  const erroredFiles: FileId[] = [];
  const savedFiles: FileId[] = [];

  await Promise.all(
    files.map(async ({ id, buffer }) => {
      try {
        const response = await fetch(fileUrl(prefix, id), {
          method: "PUT",
          headers: { "content-type": "application/octet-stream" },
          body: buffer as Uint8Array<ArrayBuffer>,
        });
        if (!response.ok) {
          throw new Error(`upload failed (${response.status})`);
        }
        savedFiles.push(id);
      } catch (error: any) {
        erroredFiles.push(id);
      }
    }),
  );

  return { savedFiles, erroredFiles };
};

export const saveToFirebase = async (
  portal: Portal,
  elements: readonly SyncableExcalidrawElement[],
  appState: AppState,
) => {
  const { roomId, roomKey, socket } = portal;
  if (!roomId || !roomKey || !socket || isSavedToFirebase(portal, elements)) {
    return null;
  }

  let stored: StoredScene | null = null;
  for (let attempt = 0; attempt < MAX_SAVE_ATTEMPTS && !stored; attempt++) {
    const current = await fetchRoom(roomId);
    let toStore: StoredScene;
    if (!current) {
      toStore = await encryptElements(roomKey, elements);
    } else {
      const previous = getSyncableElements(
        restoreElements(await decryptElements(current.scene, roomKey), null),
      );
      const reconciled = getSyncableElements(
        reconcileElements(
          elements,
          previous as OrderedExcalidrawElement[] as RemoteExcalidrawElement[],
          appState,
        ),
      );
      toStore = await encryptElements(roomKey, reconciled);
    }
    const response = await fetch(roomUrl(roomId), {
      method: "PUT",
      headers: {
        "content-type": "application/json",
        ...(current ? { "if-match": current.etag } : { "if-none-match": "*" }),
      },
      body: JSON.stringify(toStore),
    });
    if (response.status === 412) {
      // someone saved in between: reconcile against their version and retry
      continue;
    }
    if (!response.ok) {
      throw new Error(`saving the room failed (${response.status})`);
    }
    stored = toStore;
  }
  if (!stored) {
    throw new Error("saving the room failed: too many concurrent saves");
  }

  const storedElements = getSyncableElements(
    restoreElements(await decryptElements(stored, roomKey), null),
  );
  SceneVersionCache.set(socket, storedElements);
  return toBrandedType<RemoteExcalidrawElement[]>(storedElements);
};

export const loadFromFirebase = async (
  roomId: string,
  roomKey: string,
  socket: Socket | null,
): Promise<readonly SyncableExcalidrawElement[] | null> => {
  const current = await fetchRoom(roomId);
  if (!current) {
    return null;
  }
  const elements = getSyncableElements(
    restoreElements(await decryptElements(current.scene, roomKey), null, {
      deleteInvisibleElements: true,
    }),
  );
  if (socket) {
    SceneVersionCache.set(socket, elements);
  }
  return elements;
};

export const loadFilesFromFirebase = async (
  prefix: string,
  decryptionKey: string,
  filesIds: readonly FileId[],
) => {
  const loadedFiles: BinaryFileData[] = [];
  const erroredFiles = new Map<FileId, true>();

  await Promise.all(
    [...new Set(filesIds)].map(async (id) => {
      try {
        const response = await fetch(fileUrl(prefix, id));
        if (response.status < 400) {
          const { data, metadata } = await decompressData<BinaryFileMetadata>(
            new Uint8Array(await response.arrayBuffer()),
            { decryptionKey },
          );
          loadedFiles.push({
            mimeType: metadata.mimeType || MIME_TYPES.binary,
            id,
            dataURL: new TextDecoder().decode(data) as DataURL,
            created: metadata?.created || Date.now(),
            lastRetrieved: metadata?.created || Date.now(),
          });
        } else {
          erroredFiles.set(id, true);
        }
      } catch (error: any) {
        erroredFiles.set(id, true);
        console.error(error);
      }
    }),
  );

  return { loadedFiles, erroredFiles };
};
