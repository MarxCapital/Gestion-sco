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

const WORK_MAX = 2400; // taille de travail (plus grand côté)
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
  /** Rapport taille de travail / photo d'origine (≤ 1). */
  k: number;
  /** Explication si le visage n'a pas pu être repéré (cadrage alors estimé d'après la silhouette). */
  note?: string;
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
  let maxW = 0, maxY = top, minW = Infinity, minY = top, sumC = 0, cnt = 0;
  for (let y = top; y < h; y++) {
    const r = row(y); if (r.n === 0) continue;
    const wd = r.b - r.a;
    if (wd > maxW) { maxW = wd; maxY = y; minW = Infinity; }
    else if (y > maxY) {
      if (wd < minW) { minW = wd; minY = y; }
      if (minW < maxW * 0.93 && wd > minW * 1.15) break;
    }
    if (y < top + (h - top) * 0.7) { sumC += (r.a + r.b) / 2; cnt++; }
  }
  const cx = cnt ? sumC / cnt : w / 2;
  // Proportion moyenne d'une tête d'enfant (hauteur ≈ 1,55 × largeur) ; relevée entre 1,5 et 1,6 sur nos photos.
  const chin = top + Math.max(maxW, 10) * 1.55;
  return { top, chin, cx, source: "silhouette" };
}
export let detectorStatus = "";
/** Le modèle de visage travaille sur une image réduite à ~128 px : sur une photo prise de loin (visage petit dans le cadre) il ne voit rien.
 *  On lui présente donc des fenêtres serrées autour de la tête (position déduite de la silhouette), de plusieurs tailles. */
async function faceHead(work: HTMLCanvasElement, sil: Head): Promise<Head | null> {
  const det = await loadDetector();
  if (!det) { detectorStatus = "Modèle de visage indisponible (connexion ?)"; return null; }
  const W = work.width, H = work.height;
  const headH0 = Math.max(sil.chin - sil.top, 20), headW0 = headH0 / 1.5;
  const wins: { x: number; y: number; s: number }[] = [];
  for (const k of [2.0, 1.5, 2.8, 1.1, 3.8]) {
    const sd = Math.min(Math.round(headW0 * k), Math.min(W, H));
    const x = Math.round(Math.min(Math.max(sil.cx - sd / 2, 0), W - sd));
    const y = Math.round(Math.min(Math.max(sil.top + headH0 * 0.5 - sd / 2, 0), H - sd));
    wins.push({ x, y, s: sd });
  }
  wins.push({ x: 0, y: 0, s: Math.min(W, H) }); // dernier essai : image entière (carrée, haut)
  for (const win of wins) {
    try {
      const cv = newCanvas(Math.min(win.s, 640), Math.min(win.s, 640));
      cv.getContext("2d")!.drawImage(work, win.x, win.y, win.s, win.s, 0, 0, cv.width, cv.height);
      const f = det.detect(cv)?.detections?.[0];
      if (!f?.keypoints || f.keypoints.length < 4) continue;
      const k = f.keypoints.map((p: { x: number; y: number }) => ({ x: win.x + p.x * win.s, y: win.y + p.y * win.s }));
      const ipd = Math.hypot(k[0].x - k[1].x, k[0].y - k[1].y); if (ipd < 8) continue;
      const eyeY = (k[0].y + k[1].y) / 2, chin = eyeY + 1.34 * ipd, eyeX = (k[0].x + k[1].x) / 2;
      const cx = k.length >= 6 ? (eyeX + (k[4].x + k[5].x) / 2) / 2 : eyeX;
      const ratio = (chin - sil.top) / ipd;
      if (!(ratio > 2.3 && ratio < 4.6)) continue; // incohérent : fenêtre suivante
      return { top: sil.top, chin, cx, source: "visage" };
    } catch { /* fenêtre suivante */ }
  }
  detectorStatus = "Aucun visage reconnu";
  return null;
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
  detectorStatus = "";
  const head = (await faceHead(work, sil)) ?? sil;
  const out: Cutout = { canvas: cut, head, k, note: head.source === "visage" ? "" : detectorStatus };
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
/** Résolution de sortie : 600 dpi (826 × 1062) au minimum ; jusqu'à 1200 dpi si la photo d'origine contient assez de détails (jamais d'agrandissement artificiel au-delà). */
export function tailleSortie(cut: Cutout, frame: Frame = FRAME_AUTO) {
  const { top, chin } = cut.head;
  const sOrig = (SPEC.headHeight * OUT_H) / Math.max(chin - top, 1) * frame.zoom / (cut.k || 1); // pixels finaux par pixel d'origine
  const f = Math.min(2, Math.max(1, 1 / sOrig));
  const w = Math.round(OUT_W * f), h = Math.round(w * 4.5 / 3.5);
  return { w, h, dpi: Math.round(w / (3.5 / 2.54)) };
}
/** Inscrit la résolution (dpi) dans le JPEG : à l'impression ou dans Word, la photo mesure alors bien 3,5 × 4,5 cm. */
async function avecDpi(b: Blob, dpi: number): Promise<Blob> {
  const u = new Uint8Array(await b.arrayBuffer());
  if (u[0] !== 0xff || u[1] !== 0xd8) return b;
  const dens = [(dpi >> 8) & 255, dpi & 255];
  if (u[2] === 0xff && u[3] === 0xe0 && u[6] === 0x4a && u[7] === 0x46) { // JFIF déjà présent : on règle l'unité (dpi) et la densité
    u[13] = 1; u[14] = dens[0]; u[15] = dens[1]; u[16] = dens[0]; u[17] = dens[1];
    return new Blob([u], { type: "image/jpeg" });
  }
  const app0 = new Uint8Array([0xff, 0xe0, 0, 16, 0x4a, 0x46, 0x49, 0x46, 0, 1, 1, 1, dens[0], dens[1], dens[0], dens[1], 0, 0]);
  const out = new Uint8Array(2 + app0.length + u.length - 2);
  out.set(u.subarray(0, 2), 0); out.set(app0, 2); out.set(u.subarray(2), 2 + app0.length);
  return new Blob([out], { type: "image/jpeg" });
}
export async function enFichier(c: HTMLCanvasElement, original: File, dpi = 600): Promise<File> {
  const b = await avecDpi(await toBlob(c, "image/jpeg", 0.97), dpi);
  const f = new File([b], original.name.replace(/\.[^.]+$/, "") + ".jpg", { type: "image/jpeg", lastModified: original.lastModified });
  origin.set(f, sourceOf(original));
  return f;
}
/** Tout en un : détourage + cadrage automatique. */
export async function retoucher(file: File, progress?: Progress, frame: Frame = FRAME_AUTO): Promise<File> {
  const cut = await detourer(file, progress);
  const t = tailleSortie(cut, frame);
  return enFichier(composer(cut, frame, t.w, t.h), file, t.dpi);
}
