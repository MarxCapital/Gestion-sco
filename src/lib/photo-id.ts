// Photo d'identité : fond blanc + cadrage 3,5 cm × 4,5 cm.
// Tout se passe dans le navigateur. Les modèles (détourage + détection du visage) sont téléchargés une seule fois
// depuis un CDN public puis gardés par le navigateur ; la photo de l'apprenant n'est jamais envoyée sur un serveur.

/** Format final : 3,5 cm × 4,5 cm à ~600 dpi (comme la photo de référence). */
export const OUT_W = 826;
export const OUT_H = 1062;

/** Proportions relevées sur la photo de référence (identiques à toute photo d'identité retouchée). */
export const SPEC = {
  /** Espace entre le haut de la photo et le sommet des cheveux : 11 % de la hauteur (≈ 5 mm). */
  topMargin: 0.11,
  /** Hauteur de la tête (sommet des cheveux → menton) : 75 % de la hauteur (≈ 33,6 mm). */
  headHeight: 0.747,
  /** Le visage est centré : ≈ 21 % de marge de chaque côté (≈ 7,3 mm). */
  centerX: 0.5,
};

const WORK_MAX = 1600; // taille de travail (plus grand côté)
const IMGLY = "https://cdn.jsdelivr.net/npm/@imgly/background-removal@1.5.5/+esm";
const MP_LIB = "https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.14/vision_bundle.mjs";
const MP_WASM = "https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.14/wasm";
const MP_MODEL = "https://storage.googleapis.com/mediapipe-models/face_detector/blaze_face_short_range/float16/1/blaze_face_short_range.tflite";

export interface Head {
  /** Ordonnée du sommet des cheveux et du menton (pixels de l'image de travail). */
  top: number;
  chin: number;
  /** Abscisse du centre du visage. */
  cx: number;
  /** « visage » = détecté par le modèle ; « silhouette » = estimé d'après la forme découpée. */
  source: "visage" | "silhouette";
}
export interface Cutout {
  /** Personne détourée, fond transparent, bords nettoyés (aucune trace de l'ancien fond). */
  canvas: HTMLCanvasElement;
  head: Head;
}
export interface Frame {
  /** Agrandissement supplémentaire (1 = cadrage automatique). */
  zoom: number;
  /** Décalages en fraction de la largeur / hauteur de la photo finale. */
  dx: number;
  dy: number;
}
export const FRAME_AUTO: Frame = { zoom: 1, dx: 0, dy: 0 };

export type Progress = (text: string, pct?: number) => void;

// ---------- chargement ----------
async function loadBitmap(file: Blob): Promise<ImageBitmap | HTMLImageElement> {
  try { return await createImageBitmap(file, { imageOrientation: "from-image" } as ImageBitmapOptions); }
  catch {
    return await new Promise((res, rej) => {
      const img = new Image(); const url = URL.createObjectURL(file);
      img.onload = () => { URL.revokeObjectURL(url); res(img); };
      img.onerror = () => { URL.revokeObjectURL(url); rej(new Error("Image illisible")); };
      img.src = url;
    });
  }
}
const sizeOf = (b: ImageBitmap | HTMLImageElement) => ("naturalWidth" in b ? { w: b.naturalWidth, h: b.naturalHeight } : { w: b.width, h: b.height });
const newCanvas = (w: number, h: number) => { const c = document.createElement("canvas"); c.width = w; c.height = h; return c; };
const toBlob = (c: HTMLCanvasElement, type: string, q?: number) => new Promise<Blob>((res, rej) => c.toBlob(b => (b ? res(b) : rej(new Error("Export impossible"))), type, q));

// ---------- bibliothèques chargées à la demande ----------
let imglyP: Promise<any> | null = null;
function loadImgly() {
  if (!imglyP) { const u: string = IMGLY; imglyP = import(/* @vite-ignore */ u).catch(e => { imglyP = null; throw new Error("Impossible de charger le module de détourage (connexion Internet nécessaire la première fois)."); }); }
  return imglyP;
}
let detP: Promise<any> | null = null;
function loadDetector() {
  if (!detP) {
    detP = (async () => {
      const u: string = MP_LIB;
      const vision = await import(/* @vite-ignore */ u);
      const fileset = await vision.FilesetResolver.forVisionTasks(MP_WASM);
      return vision.FaceDetector.createFromOptions(fileset, { baseOptions: { modelAssetPath: MP_MODEL }, runningMode: "IMAGE", minDetectionConfidence: 0.35 });
    })().catch(() => { detP = null; return null; });
  }
  return detP;
}

// ---------- nettoyage des bords ----------
/** Retire toute trace de l'ancien fond sur le contour : léger resserrement + recoloration des bords avec la couleur de l'intérieur. */
export function cleanEdges(c: HTMLCanvasElement) {
  const w = c.width, h = c.height, ctx = c.getContext("2d")!;
  const img = ctx.getImageData(0, 0, w, h), d = img.data;
  const a0 = new Uint8ClampedArray(w * h);
  for (let i = 0; i < w * h; i++) a0[i] = d[i * 4 + 3];
  // 1) contraste de l'alpha : les très faibles valeurs deviennent 0, les très fortes 255 (supprime les voiles)
  const a1 = new Uint8ClampedArray(w * h);
  for (let i = 0; i < w * h; i++) { const v = (a0[i] - 24) / (235 - 24); a1[i] = Math.round(255 * Math.min(1, Math.max(0, v))); }
  // 2) resserrement d'1 pixel (minimum local 3×3, mélangé) : enlève la frange où le vieux fond transparaît
  const a2 = new Uint8ClampedArray(w * h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const i = y * w + x; let m = a1[i];
    if (a1[i] > 0 && a1[i] < 255 || x === 0 || y === 0 || x === w - 1 || y === h - 1) { a2[i] = m; continue; }
    const n = Math.min(a1[i - 1], a1[i + 1], a1[i - w], a1[i + w], a1[i - w - 1], a1[i - w + 1], a1[i + w - 1], a1[i + w + 1]);
    a2[i] = n < 255 ? Math.round(m * 0.35 + n * 0.65) : m;
  }
  // 3) couleur des pixels de bord = moyenne des pixels bien opaques voisins (sans mélange avec l'ancien fond)
  const R = 5, out = new Uint8ClampedArray(d);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const i = y * w + x;
    if (a2[i] === 0 || a2[i] > 250) continue;
    let r = 0, g = 0, b = 0, n = 0;
    for (let yy = Math.max(0, y - R); yy <= Math.min(h - 1, y + R); yy++) for (let xx = Math.max(0, x - R); xx <= Math.min(w - 1, x + R); xx++) {
      const j = yy * w + xx;
      if (a0[j] >= 250 && a2[j] === 255) { const k = 1 / (1 + Math.abs(xx - x) + Math.abs(yy - y)); r += d[j * 4] * k; g += d[j * 4 + 1] * k; b += d[j * 4 + 2] * k; n += k; }
    }
    if (n > 0) { out[i * 4] = r / n; out[i * 4 + 1] = g / n; out[i * 4 + 2] = b / n; }
  }
  for (let i = 0; i < w * h; i++) { d[i * 4] = out[i * 4]; d[i * 4 + 1] = out[i * 4 + 1]; d[i * 4 + 2] = out[i * 4 + 2]; d[i * 4 + 3] = a2[i]; }
  ctx.putImageData(img, 0, 0);
}

// ---------- tête ----------
export function silhouetteHead(c: HTMLCanvasElement): Head {
  const w = c.width, h = c.height, d = c.getContext("2d")!.getImageData(0, 0, w, h).data;
  const row = (y: number) => { let a = -1, b = -1, n = 0; for (let x = 0; x < w; x++) if (d[(y * w + x) * 4 + 3] > 128) { if (a < 0) a = x; b = x; n++; } return { a, b, n }; };
  let top = 0; while (top < h && row(top).n < 6) top++;
  // Largeur de la tête = largeur maximale avant les épaules. Les épaules sont repérées quand, après la zone des oreilles,
  // la silhouette se rétrécit (joues / mâchoire) puis s'élargit à nouveau (col, épaules).
  let maxW = 0, maxY = top, minW = Infinity, sumC = 0, cnt = 0;
  for (let y = top; y < h; y++) {
    const r = row(y); if (r.n === 0) continue;
    const wd = r.b - r.a;
    if (wd > maxW) { maxW = wd; maxY = y; minW = Infinity; }
    else if (y > maxY) {
      minW = Math.min(minW, wd);
      if (minW < maxW * 0.93 && wd > minW * 1.15) break;
    }
    if (y < top + (h - top) * 0.7) { sumC += (r.a + r.b) / 2; cnt++; }
  }
  const cx = cnt ? sumC / cnt : w / 2;
  return { top, chin: top + Math.max(maxW, 10) * 1.58, cx, source: "silhouette" };
}
async function faceHead(work: HTMLCanvasElement, top: number): Promise<Head | null> {
  const det = await loadDetector(); if (!det) return null;
  try {
    const res = det.detect(work);
    const f = res?.detections?.[0]; if (!f?.keypoints || f.keypoints.length < 4) return null;
    const W = work.width, H = work.height, k = f.keypoints.map((p: { x: number; y: number }) => ({ x: p.x * W, y: p.y * H }));
    const ipd = Math.hypot(k[0].x - k[1].x, k[0].y - k[1].y); if (ipd < 8) return null;
    const eyeY = (k[0].y + k[1].y) / 2, chin = eyeY + 1.34 * ipd;
    const eyeX = (k[0].x + k[1].x) / 2;
    const cx = k.length >= 6 ? (eyeX + (k[4].x + k[5].x) / 2) / 2 : eyeX;
    const ratio = (chin - top) / ipd;
    if (!(ratio > 2.3 && ratio < 4.6)) return null; // résultat incohérent : on se rabat sur la silhouette
    return { top, chin, cx, source: "visage" };
  } catch { return null; }
}

// ---------- étape lourde : détourage ----------
const cache = new WeakMap<Blob, Cutout>();
const origin = new WeakMap<Blob, File>();
/** Photo d'origine d'une photo déjà retouchée (pour pouvoir recommencer le cadrage depuis l'original). */
export const sourceOf = (f: File): File => origin.get(f) ?? f;

/** Détoure la personne (fond transparent) et repère la tête. Résultat gardé en mémoire pour régler le cadrage sans tout recalculer. */
export async function detourer(file: File, progress?: Progress): Promise<Cutout> {
  const hit = cache.get(file); if (hit) return hit;
  progress?.("Lecture de la photo…", 2);
  const bmp = await loadBitmap(file);
  const { w: sw, h: sh } = sizeOf(bmp);
  const k = Math.min(1, WORK_MAX / Math.max(sw, sh));
  const w = Math.round(sw * k), h = Math.round(sh * k);
  const work = newCanvas(w, h); work.getContext("2d")!.drawImage(bmp, 0, 0, w, h);
  if ("close" in bmp) bmp.close();

  progress?.("Préparation du détourage (premier lancement : téléchargement du modèle, 1 à 2 min)…", 5);
  const lib = await loadImgly();
  const removeBackground = lib.removeBackground ?? lib.default;
  const blob: Blob = await removeBackground(await toBlob(work, "image/png"), {
    model: "medium",
    output: { format: "image/png", quality: 1 },
    progress: (key: string, cur: number, total: number) => { if (total) progress?.(/fetch/.test(key) ? "Téléchargement du modèle…" : "Détourage en cours…", 5 + Math.round((cur / total) * 80)); },
  });
  const cut = newCanvas(w, h);
  const cb = await loadBitmap(blob);
  cut.getContext("2d")!.drawImage(cb, 0, 0, w, h);
  if ("close" in cb) cb.close();

  progress?.("Nettoyage des contours…", 90);
  cleanEdges(cut);
  const sil = silhouetteHead(cut);
  progress?.("Repérage du visage…", 95);
  const head = (await faceHead(work, sil.top)) ?? sil;
  const out = { canvas: cut, head };
  cache.set(file, out);
  progress?.("Terminé", 100);
  return out;
}

// ---------- cadrage ----------
/** Dessine la photo finale (fond blanc, 3,5 × 4,5 cm). outW/outH permettent un aperçu plus petit. */
export function composer(cut: Cutout, frame: Frame = FRAME_AUTO, outW = OUT_W, outH = OUT_H): HTMLCanvasElement {
  const out = newCanvas(outW, outH), ctx = out.getContext("2d")!;
  ctx.fillStyle = "#ffffff"; ctx.fillRect(0, 0, outW, outH);
  const { top, chin, cx } = cut.head;
  const s0 = (SPEC.headHeight * outH) / Math.max(chin - top, 1);
  const s = s0 * frame.zoom;
  // Le milieu de la tête reste fixe quand on zoome ; au zoom 1 le sommet des cheveux est à 11 % du haut.
  const midSrc = top + (chin - top) / 2;
  const midOut = SPEC.topMargin * outH + (SPEC.headHeight * outH) / 2;
  const x = SPEC.centerX * outW + frame.dx * outW - cx * s;
  const y = midOut + frame.dy * outH - midSrc * s;
  ctx.imageSmoothingEnabled = true; ctx.imageSmoothingQuality = "high";
  ctx.drawImage(cut.canvas, x, y, cut.canvas.width * s, cut.canvas.height * s);
  return out;
}
export async function enFichier(c: HTMLCanvasElement, original: File): Promise<File> {
  const b = await toBlob(c, "image/jpeg", 0.95);
  const f = new File([b], original.name.replace(/\.[^.]+$/, "") + ".jpg", { type: "image/jpeg", lastModified: original.lastModified });
  origin.set(f, sourceOf(original));
  return f;
}
/** Tout en un : détourage + cadrage automatique. */
export async function retoucher(file: File, progress?: Progress, frame: Frame = FRAME_AUTO): Promise<File> {
  const cut = await detourer(file, progress);
  return enFichier(composer(cut, frame), file);
}
