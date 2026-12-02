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

const WORK_MAX = 2000; // taille de travail (plus grand côté)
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
  /** Photo d'origine (taille de travail), pour cadrer sans retirer le fond. */
  base: HTMLCanvasElement;
  /** Méthode utilisée. */
  mode: Mode;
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
async function loadBitmap(src0: Blob, quoi = "Photo"): Promise<ImageBitmap | HTMLImageElement> {
  const errs: string[] = [];
  // Lecture complète des octets d'abord : si le fichier lui-même n'est plus lisible, l'erreur le dit clairement
  let src: Blob = src0;
  try { src = new Blob([await src0.arrayBuffer()], { type: src0.type }); } catch (e) { errs.push(`lecture du fichier : ${descr(e)}`); }
  if ((src0 as File).name) Object.defineProperty(src, "name", { value: (src0 as File).name });
  const tries: (() => Promise<ImageBitmap | HTMLImageElement>)[] = [
    () => createImageBitmap(src, { imageOrientation: "from-image" } as ImageBitmapOptions),
    () => createImageBitmap(src),
    // photo très lourde (mémoire du téléphone) : lecture directement réduite
    () => createImageBitmap(src, { resizeWidth: 2000, resizeQuality: "high", imageOrientation: "from-image" } as ImageBitmapOptions),
    () => new Promise<HTMLImageElement>((res, rej) => {
      const img = new Image(), url = URL.createObjectURL(src);
      img.onload = () => { URL.revokeObjectURL(url); res(img); };
      img.onerror = () => { URL.revokeObjectURL(url); rej(new Error("décodage navigateur refusé")); };
      img.src = url;
    }),
    () => new Promise<HTMLImageElement>((res, rej) => {
      const fr = new FileReader();
      fr.onload = () => { const img = new Image(); img.onload = () => res(img); img.onerror = () => rej(new Error("décodage refusé")); img.src = String(fr.result); };
      fr.onerror = () => rej(new Error("fichier non lisible"));
      fr.readAsDataURL(src);
    }),
  ];
  for (const t of tries) { try { return await t(); } catch (e) { errs.push(descr(e)); } }
  const name = (src as File).name ? ` « ${(src as File).name} »` : "";
  throw new Error(`${quoi}${name} illisible (${src.type || "type inconnu"}, ${Math.round(src.size / 1024)} Ko) : ${[...new Set(errs)].join(" | ")}. Un format HEIC/HEIF ou un fichier abîmé n'est pas lisible par le navigateur : renvoyez la photo en JPEG.`);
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
/** Part de l'image occupée par la personne détourée (pixels nettement opaques). */
function partPersonne(c: HTMLCanvasElement): number {
  const d = c.getContext("2d", { willReadFrequently: true })!.getImageData(0, 0, c.width, c.height).data;
  let n = 0; for (let i = 3; i < d.length; i += 4) if (d[i] > 128) n++;
  return n / (c.width * c.height);
}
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


/** Message lisible pour n'importe quelle erreur (certaines bibliothèques lèvent du texte ou des objets, pas des Error). */
export function descr(e: unknown): string {
  if (e instanceof Error) return e.message || e.name;
  if (typeof e === "string") return e;
  if (e && typeof e === "object") {
    const o = e as Record<string, unknown>;
    if (typeof o.message === "string") return o.message;
    if (typeof o.type === "string") return `événement « ${o.type} »${o.target && (o.target as { src?: string }).src ? " : " + (o.target as { src?: string }).src : ""}`;
    try { return JSON.stringify(e).slice(0, 200); } catch { /* */ }
  }
  return String(e);
}

/** Méthode 1 : bibliothèque de détourage (précise sur les cheveux). Elle travaille sur une copie réduite (1024 px : sa taille native, donc bien plus rapide),
 *  puis le masque est affiné sur la photo en pleine résolution grâce aux vrais contours. */
async function detourImgly(work: HTMLCanvasElement, progress?: Progress): Promise<HTMLCanvasElement> {
  const lib = await loadImgly();
  const removeBackground = lib.removeBackground ?? lib.default;
  if (typeof removeBackground !== "function") throw new Error("module de détourage incompatible");
  const S = Math.min(1, 1024 / Math.max(work.width, work.height));
  const sw = Math.max(1, Math.round(work.width * S)), sh = Math.max(1, Math.round(work.height * S));
  const small = newCanvas(sw, sh); const sx = small.getContext("2d")!; sx.imageSmoothingQuality = "high"; sx.drawImage(work, 0, 0, sw, sh);
  const blob: Blob = await removeBackground(await toBlob(small, "image/png"), {
    model: "medium",
    output: { format: "image/png", quality: 1 },
    progress: (key: string, cur: number, total: number) => { if (total) progress?.(/fetch/.test(key) ? "Téléchargement du modèle…" : "Détourage en cours…", 5 + Math.round((cur / total) * 75)); },
  });
  const cb = await loadBitmap(blob, "Résultat du détourage");
  const rc = newCanvas(sw, sh), rx = rc.getContext("2d", { willReadFrequently: true })!;
  rx.drawImage(cb, 0, 0, sw, sh);
  if ("close" in cb) cb.close();
  const d = rx.getImageData(0, 0, sw, sh).data, mask = new Float32Array(sw * sh);
  for (let i = 0; i < mask.length; i++) mask[i] = d[i * 4 + 3] / 255;
  progress?.("Affinage des contours…", 85);
  return appliquerMasque(work, mask, sw, sh);
}

/** Filtre guidé (He et al.) : affine un masque grossier en suivant les vrais contours de la photo (guide = luminosité). */
export function guidedFilter(I: Float32Array, p: Float32Array, w: number, h: number, r: number, eps: number): Float32Array {
  const box = (src: Float32Array) => {
    const tmp = new Float32Array(w * h), out = new Float32Array(w * h);
    for (let y = 0; y < h; y++) { let acc = 0; const row = y * w;
      for (let x = -r; x <= r; x++) acc += src[row + Math.min(w - 1, Math.max(0, x))];
      for (let x = 0; x < w; x++) { tmp[row + x] = acc / (2 * r + 1); acc += src[row + Math.min(w - 1, x + r + 1)] - src[row + Math.max(0, x - r)]; } }
    for (let x = 0; x < w; x++) { let acc = 0;
      for (let y = -r; y <= r; y++) acc += tmp[Math.min(h - 1, Math.max(0, y)) * w + x];
      for (let y = 0; y < h; y++) { out[y * w + x] = acc / (2 * r + 1); acc += tmp[Math.min(h - 1, y + r + 1) * w + x] - tmp[Math.max(0, y - r) * w + x]; } }
    return out;
  };
  const mul = (a: Float32Array, b: Float32Array) => { const o = new Float32Array(a.length); for (let i = 0; i < a.length; i++) o[i] = a[i] * b[i]; return o; };
  const mI = box(I), mP = box(p), mIP = box(mul(I, p)), mII = box(mul(I, I));
  const a = new Float32Array(w * h), b = new Float32Array(w * h);
  for (let i = 0; i < a.length; i++) { const cov = mIP[i] - mI[i] * mP[i], v = mII[i] - mI[i] * mI[i]; a[i] = cov / (v + eps); b[i] = mP[i] - a[i] * mI[i]; }
  const ma = box(a), mb = box(b), q = new Float32Array(w * h);
  for (let i = 0; i < q.length; i++) q[i] = ma[i] * I[i] + mb[i];
  return q;
}
const smooth = (a: number, b: number, v: number) => { const t = Math.min(1, Math.max(0, (v - a) / (b - a))); return t * t * (3 - 2 * t); };

/** Affine un masque (valeurs 0..1, taille mw×mh) et l'applique à la photo : renvoie la personne sur fond transparent. */
export function appliquerMasque(work: HTMLCanvasElement, mask: Float32Array, mw: number, mh: number): HTMLCanvasElement {
  const w = work.width, h = work.height, S = Math.min(1, 900 / Math.max(w, h));
  const sw = Math.round(w * S), sh = Math.round(h * S);
  // 1) masque → taille de calcul (interpolation douce)
  const mc = newCanvas(mw, mh), mx = mc.getContext("2d")!, mi = mx.createImageData(mw, mh);
  for (let i = 0; i < mw * mh; i++) { const v = Math.round(255 * Math.min(1, Math.max(0, mask[i]))); mi.data[i * 4] = mi.data[i * 4 + 1] = mi.data[i * 4 + 2] = v; mi.data[i * 4 + 3] = 255; }
  mx.putImageData(mi, 0, 0);
  const sc = newCanvas(sw, sh), sx = sc.getContext("2d", { willReadFrequently: true })!;
  sx.imageSmoothingQuality = "high"; sx.drawImage(mc, 0, 0, sw, sh);
  const mdat = sx.getImageData(0, 0, sw, sh).data, p = new Float32Array(sw * sh);
  for (let i = 0; i < p.length; i++) p[i] = smooth(0.25, 0.75, mdat[i * 4] / 255);
  // 2) guide = photo réduite
  sx.drawImage(work, 0, 0, sw, sh);
  const idat = sx.getImageData(0, 0, sw, sh).data, I = new Float32Array(sw * sh);
  for (let i = 0; i < I.length; i++) I[i] = (0.299 * idat[i * 4] + 0.587 * idat[i * 4 + 1] + 0.114 * idat[i * 4 + 2]) / 255;
  const q = guidedFilter(I, p, sw, sh, Math.max(4, Math.round(sw / 110)), 2e-3);
  // 3) alpha final → taille de travail
  const ac = newCanvas(sw, sh), ax = ac.getContext("2d")!, ai = ax.createImageData(sw, sh);
  for (let i = 0; i < q.length; i++) { const v = Math.round(255 * smooth(0.3, 0.7, q[i])); ai.data[i * 4] = ai.data[i * 4 + 1] = ai.data[i * 4 + 2] = v; ai.data[i * 4 + 3] = 255; }
  ax.putImageData(ai, 0, 0);
  const full = newCanvas(w, h), fx = full.getContext("2d", { willReadFrequently: true })!;
  fx.imageSmoothingQuality = "high"; fx.drawImage(ac, 0, 0, w, h);
  const al = fx.getImageData(0, 0, w, h).data;
  const out = newCanvas(w, h), ox = out.getContext("2d")!;
  ox.drawImage(work, 0, 0);
  const od = ox.getImageData(0, 0, w, h);
  for (let i = 0; i < w * h; i++) od.data[i * 4 + 3] = al[i * 4];
  ox.putImageData(od, 0, 0);
  return out;
}

let imglyHS = ""; // motif d'échec de la méthode 1 (vide = utilisable)
let segP: Promise<any> | null = null;
function loadSegmenter() {
  if (!segP) {
    segP = (async () => {
      const u: string = MP_LIB;
      const vision = await import(/* @vite-ignore */ u);
      const fileset = await vision.FilesetResolver.forVisionTasks(MP_WASM);
      return vision.ImageSegmenter.createFromOptions(fileset, {
        baseOptions: { modelAssetPath: "https://storage.googleapis.com/mediapipe-models/image_segmenter/selfie_multiclass_256x256/float32/latest/selfie_multiclass_256x256.tflite" },
        runningMode: "IMAGE", outputCategoryMask: false, outputConfidenceMasks: true,
      });
    })().catch(e => { segP = null; throw e; });
  }
  return segP;
}
/** Méthode 2 : segmentation de personne MediaPipe (petit modèle, très fiable à charger), puis affinage des contours par filtre guidé. */
async function detourMediaPipe(work: HTMLCanvasElement, progress?: Progress): Promise<HTMLCanvasElement> {
  progress?.("Chargement du modèle (environ 16 Mo, une seule fois)…", 20);
  const seg = await loadSegmenter();
  progress?.("Détourage en cours…", 50);
  const res = seg.segment(work);
  const m0 = res.confidenceMasks?.[0]; if (!m0) throw new Error("aucun masque produit");
  const bg = m0.getAsFloat32Array(), mw = m0.width, mh = m0.height;
  const person = new Float32Array(bg.length); for (let i = 0; i < bg.length; i++) person[i] = 1 - bg[i];
  res.close?.();
  progress?.("Affinage des contours…", 75);
  return appliquerMasque(work, person, mw, mh);
}

/** Détoure la personne (fond transparent) et repère la tête. Résultat gardé en mémoire pour régler le cadrage sans tout recalculer. */
export type Mode = "rapide" | "precis";
const enCours = new WeakMap<Blob, { mode: Mode; p: Promise<Cutout> }>();
/** Détourage d'une photo. « rapide » : petit modèle (≈ 16 Mo, quelques secondes) ; « precis » : gros modèle (≈ 80 Mo), meilleur sur les cheveux.
 *  Le travail en cours est partagé : demander deux fois la même photo ne la traite qu'une fois. */
export function detourer(file0: File, progress?: Progress, mode: Mode = "rapide"): Promise<Cutout> {
  const file = sourceOf(file0); // toujours repartir de la photo d'origine, jamais d'une photo déjà retouchée
  const hit = cache.get(file);
  if (hit && (hit.mode === "precis" || mode === "rapide")) return Promise.resolve(hit);
  const cur = enCours.get(file);
  if (cur && (cur.mode === mode || cur.mode === "precis")) return cur.p;
  const p: Promise<Cutout> = (async () => { if (cur) await cur.p.catch(() => {}); return detourerReel(file, progress, mode); })()
    .finally(() => { if (enCours.get(file)?.p === p) enCours.delete(file); });
  enCours.set(file, { mode, p });
  return p;
}
/** Prépare une photo en arrière-plan (pour la suivante de la liste) ; les erreurs sont ignorées, la photo sera retraitée à l'ouverture. */
export function prechauffer(file: File) { detourer(file).catch(() => {}); }
const avecDelai = <T,>(p: Promise<T>, ms: number, quoi: string) => new Promise<T>((res, rej) => {
  const t = setTimeout(() => rej(new Error(`${quoi} : trop long (connexion trop lente ?)`)), ms);
  p.then(v => { clearTimeout(t); res(v); }, e => { clearTimeout(t); rej(e); });
});
async function detourerReel(file: File, progress: Progress | undefined, mode: Mode): Promise<Cutout> {
  progress?.("Lecture de la photo…", 2);
  const bmp = await loadBitmap(file);
  const { w: sw, h: sh } = sizeOf(bmp);
  const k = Math.min(1, WORK_MAX / Math.max(sw, sh));
  const w = Math.round(sw * k), h = Math.round(sh * k);
  const work = newCanvas(w, h); work.getContext("2d")!.drawImage(bmp, 0, 0, w, h);
  if ("close" in bmp) bmp.close();

  progress?.(mode === "precis" ? "Préparation du détourage précis (téléchargement du modèle, plus lent la 1re fois)…" : "Préparation du détourage (petit modèle, téléchargé une seule fois)…", 5);
  // Deux méthodes ; un résultat n'est accepté que si la silhouette est plausible (une personne occupe une part raisonnable de l'image).
  const precis = { nom: "méthode précise", run: () => avecDelai(detourImgly(work, progress), 240000, "Modèle précis"), skip: imglyHS };
  const rapide = { nom: "méthode rapide", run: () => avecDelai(detourMediaPipe(work, progress), 120000, "Modèle rapide") };
  const essais: { nom: string; run: () => Promise<HTMLCanvasElement>; skip?: string }[] = mode === "precis" ? [precis, rapide] : [rapide, precis];
  let cut: HTMLCanvasElement | null = null, meilleur: { c: HTMLCanvasElement; part: number } | null = null;
  const pbs: string[] = [];
  for (const e of essais) {
    if (e.skip) { pbs.push(`${e.nom} : ${e.skip}`); continue; }
    try {
      progress?.(e === essais[0] ? "Détourage…" : "Autre méthode de détourage…", 8);
      const c = await e.run(), part = partPersonne(c);
      if (part >= 0.04 && part <= 0.97) { cut = c; break; }
      pbs.push(`${e.nom} : silhouette invraisemblable (${Math.round(part * 100)} % de l'image)`);
      if (!meilleur || Math.abs(part - 0.3) < Math.abs(meilleur.part - 0.3)) meilleur = { c, part };
    } catch (err) {
      pbs.push(`${e.nom} : ${descr(err)}`);
      if (e === precis && !imglyHS && !/trop long/.test(descr(err))) imglyHS = descr(err); // on ne réessaie pas à chaque photo de la session
    }
  }
  if (!cut) {
    if (!meilleur) throw new Error(`Détourage impossible. ${pbs.join(". ")}`);
    cut = meilleur.c; // aucun résultat convaincant : on garde le moins mauvais, l'écran propose de cadrer sans détourage
  }

  progress?.("Nettoyage des contours…", 90);
  cleanEdges(cut);
  const sil = silhouetteHead(cut);
  progress?.("Repérage du visage…", 95);
  detectorStatus = "";
  const head = (await faceHead(work, sil)) ?? sil;
  const out: Cutout = { canvas: cut, head, k, base: work, mode, note: head.source === "visage" ? "" : detectorStatus };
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

/** Sans détourage : la tête est supposée au centre-haut de la photo ; à corriger avec « Placer la tête moi-même ». */
export function silhouetteSansFond(c: Cutout): Head {
  const w = c.base.width, h = c.base.height;
  return { top: h * 0.22, chin: h * 0.22 + h * 0.4, cx: w / 2, source: "silhouette" };
}
