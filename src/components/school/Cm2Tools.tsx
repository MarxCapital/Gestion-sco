import { useAutofillSettings } from "@/lib/autofill-settings";
import { downloadFiles, saveBlob } from "@/lib/download-many";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { ArrowDown, ArrowUp, CheckCircle2, Wand2, Download, FileText, Loader2, Printer, RefreshCw, Trash2, Upload } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import {
  CM2_INDEX, NIVEAUX_DEFAUT, getJSZip, detectMoyenneColumns, ficheHtml, getLearner, guessMap, imprimerHtml,
  nomFichier, readListFile, trierPhotos, versJpg,
  type FicheOptions, type ListMap, type ListRow,
} from "@/lib/cm2-tools";
import InscriptionTab from "./InscriptionTab";
import CarteTab from "./CarteTab";
import PhotoEditor from "./PhotoEditor";

import { usePhotoBook } from "@/hooks/usePhotoBook";
import { normalizePhoto, clearRosterScope, exportBackup, importBackup, keepStorage, loadRoster, nameKey, saveRoster as saveRosterRaw } from "@/lib/photo-library";
import { useSchoolYear } from "@/contexts/SchoolYearContext";
import { sdb } from "@/lib/school-db";
import { sortStudents } from "@/lib/school";
import { mergeDbRoster } from "@/lib/school-roster";
import { examYear } from "@/lib/school-year";
import { loadSchoolStatus, readLocalStatus, saveLocalStatus, saveSchoolStatus, type SchoolStatus } from "@/lib/school-status";
import { DEFAULT_COMMON, EMPTY_MANUAL, getCandidate, matchPhotos, missingFiche, withDefaults, type Candidate, type Common, type Manual } from "@/lib/cep-inscription";
import { loadCommon, loadManual, saveCommon, saveManual } from "@/lib/cm2-manual";
import "./cm2-fiche.css";

const selectClass = "h-9 rounded-md border border-input bg-background px-2 text-sm max-w-full";
const FIELDS: { key: keyof ListMap; label: string; optional?: boolean }[] = [
  { key: "mat", label: "Matricule", optional: true },
  { key: "nom", label: "Nom" },
  { key: "pre", label: "Prénom(s)" },
  { key: "nai", label: "Date de naissance", optional: true },
  { key: "lie", label: "Lieu de naissance", optional: true },
  { key: "sex", label: "Sexe", optional: true },
];

function ColumnSelect({ value, headers, optional, onChange }: { value: string; headers: string[]; optional?: boolean; onChange: (v: string) => void }) {
  return (
    <select className={selectClass} value={value} onChange={e => onChange(e.target.value)}>
      {optional && <option value="">— aucune —</option>}
      {headers.map(h => <option key={h} value={h}>{h}</option>)}
    </select>
  );
}

/** Emplacement vide dans la liste des photos (une photo placée à la 11e position alors que les précédentes manquent encore). */
const VIDE = new File([], "");
const vide = (f: File) => f.size === 0 && f.name === "";

/** `scopeKey` : identifiant local d'une école sans compte (espace prestataire) ; les photos et la liste lui sont rattachées. */
export default function Cm2Tools({ schoolName, schoolId, scopeKey, listFromDb, forcedTab }: { schoolName?: string | null; schoolId?: string | null; scopeKey?: string | null; listFromDb?: boolean; forcedTab?: string }) {
  /** Compte École : la liste de la classe (onglet « Élèves ») sert directement, sans nouvel import. */
  const fixedList = !!listFromDb && !!schoolId;
  const { year, readOnly } = useSchoolYear();
  const schoolKey = scopeKey || schoolId || "local";
  /** Compte prestataire : la liste d'une école ne dépend pas de l'année (elle reste tant qu'on ne la supprime pas). */
  const rosterYear = scopeKey ? "all" : year;
  const saveRoster = (key: string, _y: string, d: { headers: string[]; rows: ListRow[]; map: ListMap }) => {
    void saveRosterRaw(key, rosterYear, d).then(ok => { if (!ok) toast.warning("La liste n'a pas pu être mémorisée sur cet appareil (espace de stockage plein ou bloqué). Elle sera à réimporter."); });
  };
  useEffect(() => { if (scopeKey) keepStorage(); }, [scopeKey]);

  // ----- Renseignements manuels (fiche d'inscription + fiche scolaire) -----
  const [manual, setManualAll] = useState<Record<string, Manual>>(() => loadManual(schoolKey, year));
  const [common, setCommonState] = useState<Common>(() => loadCommon(schoolKey));
  const [statut, setStatut] = useState<SchoolStatus | null>(null);
  useEffect(() => { let on = true; if (schoolId) loadSchoolStatus(schoolId).then(s => { if (on) setStatut(s); }); else if (scopeKey) setStatut(readLocalStatus(scopeKey)); return () => { on = false; }; }, [schoolId, scopeKey]);
  const setManual = (key: string, patch: Partial<Manual>) =>
    setManualAll(all => { const next = { ...all, [key]: withDefaults({ ...(all[key] ?? EMPTY_MANUAL), ...patch }) }; saveManual(schoolKey, year, next); return next; });
  const applyAll = (patch: Partial<Manual>) =>
    setManualAll(all => {
      const next = { ...all };
      cands.forEach(c => {
        const cur = withDefaults(next[c.key]);
        const merged: any = { ...cur };
        Object.keys(patch).forEach(k => { if (!(cur as any)[k]) merged[k] = (patch as any)[k]; });
        next[c.key] = merged;
      });
      saveManual(schoolKey, year, next);
      return next;
    });
  const setCommon = (patch: Partial<Common>) => setCommonState(c => { const next = { ...c, ...patch }; saveCommon(schoolKey, next); return next; });
  const changeStatut = async (s: SchoolStatus) => {
    setStatut(s);
    if (!schoolId) { if (scopeKey) saveLocalStatus(scopeKey, s); return; }
    const r = await saveSchoolStatus(schoolId, s);
    if (!r.db) toast.warning("Statut gardé sur cet appareil. Pour l'enregistrer dans le profil, exécutez la migration SQL « school_status ».");
  };

  // ----- Liste commune -----
  const [headers, setHeaders] = useState<string[]>([]);
  const [rows, setRows] = useState<ListRow[]>([]);
  const [map, setMap] = useState<ListMap>({ mat: "", nom: "", pre: "", nai: "", lie: "", sex: "" });
  const [listMsg, setListMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [reading, setReading] = useState(false);
  const [dbCount, setDbCount] = useState<number | null>(null);
  const loadFromDb = async (quiet = false) => {
    const { data, error } = await sdb("students").select("*").eq("school_year", year).eq("school_id", schoolId);
    if (error) { if (!quiet) setListMsg({ ok: false, text: "Impossible de lire la liste de la classe pour le moment." }); return; }
    const list = sortStudents((data || []) as any[]) as any[];
    setDbCount(list.length);
    const local = await loadRoster(schoolKey, year);
    const m = mergeDbRoster(list, local);
    setHeaders(m.headers); setRows(m.rows); setMap(m.map);
    setListMsg(list.length ? { ok: true, text: `${list.length} apprenants de la classe (liste de l'onglet « Élèves »).` } : null);
  };
  // La liste est gardée : elle revient toute seule à la prochaine ouverture (même école, même année)
  useEffect(() => {
    let on = true;
    if (fixedList) { void loadFromDb(); return () => { on = false; }; }
    (async () => (await loadRoster(schoolKey, rosterYear)) ?? (scopeKey ? await loadRoster(schoolKey, year) : null))().then(r => { if (on && r && r.rows.length) { setHeaders(r.headers); setRows(r.rows); setMap(r.map); setListMsg({ ok: true, text: `${r.rows.length} apprenants retrouvés (liste mémorisée sur cet appareil).` }); } });
    return () => { on = false; };
  }, [schoolKey, year, fixedList]); // eslint-disable-line react-hooks/exhaustive-deps

  // ----- Photos (renommage) -----
  const [photos, setPhotos] = useState<File[]>([]);
  const [zipping, setZipping] = useState<string | null>(null);

  // ----- Fiche scolaire -----
  const [ecole, setEcole] = useState(schoolName ?? "");
  const [dateFiche, setDateFiche] = useState(new Date().toLocaleDateString("fr-FR"));
  const [scolariteComplete, setScolariteComplete] = useState(false);
  const [niveaux, setNiveaux] = useState(NIVEAUX_DEFAUT.map(n => ({ ...n })));
  const [usePhoto, setUsePhoto] = useState(false);
  const [sel, setSel] = useState(0);

  useEffect(() => { if (!ecole && schoolName) setEcole(schoolName); }, [schoolName]); // eslint-disable-line react-hooks/exhaustive-deps

  const moyCols = useMemo(() => detectMoyenneColumns(headers), [headers]);
  const moyDetectees = moyCols.map((h, i) => (h ? niveaux[i].k : null)).filter(Boolean) as string[];

  // URL d'aperçu des photos, libérées au démontage
  const urls = useRef(new Map<File, string>());
  const urlOf = (f: File) => {
    if (!urls.current.has(f)) urls.current.set(f, URL.createObjectURL(f));
    return urls.current.get(f)!;
  };
  useEffect(() => () => { urls.current.forEach(u => URL.revokeObjectURL(u)); urls.current.clear(); }, []);

  const photosTriees = photos; // ordre de sélection, modifiable photo par photo
  /** Copie la photo en mémoire dès le choix : sur Android, un fichier choisi dans la galerie peut devenir illisible plus tard (« image illisible »). */
  const enMemoire = async (f: File) => { try { return new File([await f.arrayBuffer()], f.name, { type: f.type, lastModified: f.lastModified }); } catch { return f; } };
  const ajouterPhotos = async (picked0: File[]) => {
    const picked = await Promise.all(picked0.map(enMemoire));
    const cle = (f: File) => `${f.name}|${f.size}|${f.lastModified}`;
    const deja = new Set(photos.map(cle));
    const neuves = picked.filter(f => { const k = cle(f); if (deja.has(k)) return false; deja.add(k); return true; });
    if (neuves.length < picked.length) toast.info(`${picked.length - neuves.length} photo(s) déjà choisie(s) ignorée(s).`);
    setPhotos(p => { const a = [...p]; const q = [...neuves]; for (let i = 0; i < a.length && q.length; i++) if (vide(a[i])) a[i] = q.shift()!; return [...a, ...q]; });
  };
  /** Ajout d'UNE photo à une position précise (les suivantes se décalent). */
  const [insPos, setInsPos] = useState("");
  const [showImport, setShowImport] = useState(false);
  /** Retouche depuis la galerie des photos de l'école : une photo (single) ou toutes, une à une. */
  const [gal, setGal] = useState<{ list: number[]; pos: number; single: boolean } | null>(null);
  const ajouterEnPosition = async (f0?: File) => {
    if (!f0) return;
    const f = await enMemoire(f0);
    const cle = (x: File) => `${x.name}|${x.size}|${x.lastModified}`;
    if (photos.some(x => cle(x) === cle(f))) { toast.info("Cette photo est déjà dans la liste."); return; }
    const v = parseInt(insPos, 10);
    const pos = Number.isFinite(v) && v >= 1 ? v : photos.length + 1;
    setPhotos(p => {
      const a = [...p];
      if (pos <= a.length) { if (vide(a[pos - 1])) a[pos - 1] = f; else a.splice(pos - 1, 0, f); }
      else { while (a.length < pos - 1) a.push(VIDE); a.push(f); }
      return a;
    });
    toast.success(`Photo ajoutée à la position ${pos}.`);
    setInsPos("");
  };
  /** Retouche photo d'identité (fond blanc + cadrage 3,5 × 4,5 cm) : une photo (éditeur) ou toutes d'un coup. */
  const [editIdx, setEditIdx] = useState<number | null>(null);
  /** « Retoucher toutes » : les photos sont présentées une à une (traitée à l'ouverture), avec Précédent / Passer / Enregistrer et suivant. */
  const [review, setReview] = useState<{ list: number[]; pos: number } | null>(null);
  const lancerRevue = () => {
    const list = photos.map((f, i) => (vide(f) ? -1 : i)).filter(i => i >= 0);
    if (list.length) setReview({ list, pos: 0 });
  };
  const revueIdx = review ? review.list[review.pos] : null;
  const revueNav = review ? {
    pos: review.pos, total: review.list.length,
    onPrev: review.pos > 0 ? () => setReview(r => (r && r.pos > 0 ? { ...r, pos: r.pos - 1 } : r)) : undefined,
    onNext: () => setReview(r => (r && r.pos + 1 < r.list.length ? { ...r, pos: r.pos + 1 } : null)),
  } : undefined;
  /** Avant retouche, la photo est préparée exactement comme celles de l'école mémorisées (JPEG 640 px, orientation corrigée) : même détourage, mêmes résultats. */
  const normRef = useRef(new WeakMap<File, File>());
  const [, setNormTick] = useState(0);
  const preparer = (f: File | null | undefined) => {
    if (!f || vide(f)) return;
    if (normRef.current.has(f)) return;
    normalizePhoto(f).then(b => { normRef.current.set(f, new File([b], f.name.replace(/\.[^.]+$/, "") + ".jpg", { type: "image/jpeg", lastModified: f.lastModified })); setNormTick(t => t + 1); })
      .catch(() => { normRef.current.set(f, f); setNormTick(t => t + 1); });
  };
  const deplacerPhoto = (from: number, to: number) => setPhotos(p => { const a = [...p]; const [f] = a.splice(from, 1); a.splice(Math.max(0, Math.min(to - 1, a.length)), 0, f); return a; });

  const { settings: autofill } = useAutofillSettings();
  const options: FicheOptions = { ecole, date: dateFiche, scolariteComplete, niveaux, autoFill: autofill.autofill_fiche_scolaire };
  const photoUrl = (i: number | null) => {
    if (!usePhoto || i === null) return "";
    const c = cands[i];
    const f = c ? book.photos[c.key] : undefined;
    return f ? urlOf(f) : "";
  };
  const cands = useMemo<Candidate[]>(() => rows.map(r => getCandidate(r, map)).filter(Boolean) as Candidate[], [rows, map]);
  const book = usePhotoBook(schoolKey, cands);
  /** L'école a déjà des photos rattachées à sa liste : on les affiche toutes, avec seulement « Remplacer ». */
  const galerie = book.loaded && book.matched > 0 && cands.length > 0;
  /** Lignes du tableau qui correspondent aux candidats (même ordre) : sert à nommer les fichiers de la galerie. */
  const rowsCands = useMemo(() => rows.filter(r => getCandidate(r, map)), [rows, map]);
  const nomGalerie = (i: number) => (rowsCands[i] ? nomFichier(rowsCands[i], map) : `photo_${i + 1}.jpg`);
  const [dlGal, setDlGal] = useState<string | null>(null);
  const telechargerUne = async (f: File, nom: string) => {
    try { saveBlob(new Blob([await versJpg(f)], { type: "image/jpeg" }), nom); }
    catch (e) { toast.error(e instanceof Error ? e.message : "Échec du téléchargement"); }
  };
  const telechargerGalerie = async () => {
    setDlGal("Préparation…");
    try {
      const used: Record<string, number> = {}, items: { name: string; get: () => Promise<Blob> }[] = [];
      cands.forEach((c, i) => {
        const f = book.photos[c.key]; if (!f) return;
        let nom = nomGalerie(i);
        if (used[nom]) { used[nom]++; nom = nom.replace(/\.jpg$/, `_${used[nom]}.jpg`); } else used[nom] = 1;
        items.push({ name: nom, get: async () => new Blob([await versJpg(f)], { type: "image/jpeg" }) });
      });
      await downloadFiles(items, (d, n) => setDlGal(`Téléchargement ${d}/${n}…`));
      toast.success(`${items.length} photos enregistrées une à une.`);
    } catch (e) { toast.error(e instanceof Error ? e.message : "Échec du téléchargement"); }
    finally { setDlGal(null); }
  };
  // Compte École : une correction faite dans l'assistant est aussi enregistrée dans « Élèves » (une seule liste pour tout).
  const dbQueue = useRef(new Map<string, Record<string, string | null>>());
  const dbTimer = useRef<ReturnType<typeof setTimeout>>();
  const flushDb = async () => {
    const q = dbQueue.current; dbQueue.current = new Map();
    for (const [id, ch] of q) {
      const { error } = await sdb("students").update(ch).eq("id", id);
      if (error && /date_naissance|lieu_naissance/.test(error.message || "")) {
        const { date_naissance: _a, lieu_naissance: _b, ...rest } = ch;
        if (Object.keys(rest).length) await sdb("students").update(rest).eq("id", id);
      }
    }
  };
  const pushToDb = (before: ListRow[], after: ListRow[]) => {
    if (!fixedList || readOnly) return;
    after.forEach((r, i) => {
      const b = before[i]; const id = r._id; if (!id || !b || b._id !== id) return;
      const ch: Record<string, string | null> = {};
      const cmp = (col: string, key: string, required = false) => { if (!col || r[col] === b[col]) return; const v = String(r[col] ?? "").trim(); if (required && !v) return; ch[key] = v || null; };
      cmp(map.mat, "matricule"); cmp(map.nom, "nom", true); cmp(map.pre, "prenoms"); cmp(map.sex, "sexe"); cmp(map.nai, "date_naissance"); cmp(map.lie, "lieu_naissance");
      if (Object.keys(ch).length) dbQueue.current.set(String(id), { ...dbQueue.current.get(String(id)), ...ch });
    });
    clearTimeout(dbTimer.current); dbTimer.current = setTimeout(() => { void flushDb(); }, 900);
  };
  const setRowsSaved = (r: ListRow[]) => { pushToDb(rows, r); setRows(r); saveRoster(schoolKey, year, { headers, rows: r, map }); };
  useEffect(() => { if (rows.length) saveRoster(schoolKey, year, { headers, rows, map }); }, [map]); // eslint-disable-line react-hooks/exhaustive-deps
  const learner = (i: number) => {
    const l = getLearner(rows[i], map, moyCols);
    const c = cands[i];
    if (!l || !c) return l;
    const m = manual[c.key];
    if (!m) return l;
    return {
      ...l,
      extra: { piece: m.piece, pere: m.pere, profPere: m.profPere, mere: m.mere, profMere: m.profMere, tuteur: m.tuteur },
      moyennes: l.moyennes.map((v, k) => (k !== CM2_INDEX && m.moy[k]?.trim() ? m.moy[k].trim() : v)),
    };
  };
  const apercuHtml = useMemo(() => {
    const i = rows.length ? Math.min(sel, rows.length - 1) : null;
    return ficheHtml(i === null ? null : learner(i), options, photoUrl(i));
  }, [rows, map, moyCols, manual, cands, sel, ecole, dateFiche, scolariteComplete, niveaux, autofill.autofill_fiche_scolaire, usePhoto, book.photos]); // eslint-disable-line react-hooks/exhaustive-deps

  // Mise à l'échelle de l'aperçu (la fiche fait 937 px de large)
  const wrapRef = useRef<HTMLDivElement>(null);
  const innerRef = useRef<HTMLDivElement>(null);
  const fit = () => {
    const wrap = wrapRef.current, inner = innerRef.current;
    if (!wrap || !inner) return;
    const k = Math.min(1, wrap.clientWidth / 937);
    inner.style.transform = `scale(${k})`;
    inner.style.transformOrigin = "top left";
    wrap.style.height = inner.offsetHeight * k + "px";
  };
  useLayoutEffect(fit, [apercuHtml]);
  useEffect(() => { window.addEventListener("resize", fit); return () => window.removeEventListener("resize", fit); }, []);
  // Les onglets masqués ont une largeur nulle : on recalcule à l'affichage
  const [tabState, setTab] = useState("photos");
  /** Compte prestataire : l'onglet est choisi dans le menu, la barre d'onglets est masquée. */
  const tab = forcedTab ?? tabState;
  useEffect(() => { const t = setTimeout(fit, 50); return () => clearTimeout(t); }, [tab]);

  const onListFile = async (file: File | undefined) => {
    if (!file) return;
    setReading(true);
    try {
      const { headers: h, rows: r, map: gm, notes } = await readListFile(file, { fixed: true });
      setHeaders(h); setRows(r); setMap(gm); setSel(0); saveRoster(schoolKey, year, { headers: h, rows: r, map: gm });
      setListMsg({ ok: true, text: `${r.length} apprenants importés. Vérifiez les colonnes choisies.${notes.length ? " " + notes.join(" ") : ""}${gm.mat ? "" : " Aucune colonne « matricule » trouvée dans le fichier."}` });
    } catch (e) {
      if (e instanceof Error && /^Fichier à 10 colonnes/.test(e.message)) { setListMsg({ ok: false, text: e.message + " Chaque fichier doit avoir exactement : N° d'ordre, Matricule, Nom, Prénoms, Sexe, Nationalité, Date de naissance, Lieu de naissance, NPI, Handicap." }); setReading(false); return; }
      setListMsg({ ok: false, text: "Fichier illisible. Utilisez un PDF contenant du texte (pas une image scannée), un Excel (.xlsx) ou un CSV." });
    } finally { setReading(false); }
  };

  const n = rows.length;
  const photoMsg = (k: number) =>
    k === 0 ? null : { ok: k === n, text: `${k} photos pour ${n} apprenants${k === n ? "" : " : les nombres ne correspondent pas, le décalage touchera tous les suivants."}` };

  // Dès que chaque photo a son apprenant (même nombre), le lien est mémorisé automatiquement.
  const lastSig = useRef("");
  const sigOf = () => photosTriees.map((f, i) => `${f.name}:${f.size}>${cands[i] ? nameKey(cands[i].nom, cands[i].prenoms) : ""}`).join("|");
  const memoriser = async (force = false) => {
    const k = Math.min(photosTriees.length, cands.length);
    const pairs = Array.from({ length: k }, (_, i) => ({ cand: cands[i], file: photosTriees[i] })).filter(x => !vide(x.file));
    const { ok, ko } = await book.putMany(pairs);
    lastSig.current = sigOf();
    toast.success(`${ok} photo(s) mémorisée(s) pour l'école${ko ? `, ${ko} illisible(s)` : ""}. Elles serviront seules pour la fiche, l'inscription et la carte.${force ? "" : ""}`);
  };
  useEffect(() => {
    if (!photosTriees.length || photosTriees.length !== cands.length || photosTriees.some(vide)) return;
    if (sigOf() === lastSig.current) return;
    memoriser();
  }, [photosTriees, cands]); // eslint-disable-line react-hooks/exhaustive-deps

  const importerNommees = async (files: File[]) => {
    if (!files.length) return;
    const res = matchPhotos(files.map(f => f.name), cands);
    const pairs = [...res.matched].map(([key, idx]) => ({ cand: cands.find(c => c.key === key)!, file: files[idx] }));
    const { ok } = await book.putMany(pairs);
    toast.success(`${ok} photo(s) rattachée(s) et mémorisée(s).${res.unmatchedFiles.length ? ` Non reconnus : ${res.unmatchedFiles.map(i => files[i].name).join(", ")}.` : ""}`);
  };
  const sauvegarder = async () => {
    const { blob, count } = await exportBackup(schoolKey, await getJSZip());
    if (!count) { toast.info("Aucune photo à sauvegarder."); return; }
    const a = document.createElement("a"); a.href = URL.createObjectURL(blob); a.download = "photos_ecole_sauvegarde.zip"; a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 1500);
  };
  const restaurer = async (f?: File) => {
    if (!f) return;
    try { const k = await importBackup(schoolKey, f, await getJSZip()); await book.refresh(); toast.success(`${k} photo(s) restaurée(s).`); }
    catch (e) { toast.error(e instanceof Error ? e.message : "Sauvegarde illisible"); }
  };

  const telechargerZip = async () => {
    setZipping("Préparation…");
    try {
      const used: Record<string, number> = {};
      const total = Math.min(photosTriees.length, rows.length);
      const items = [];
      for (let i = 0; i < total; i++) {
        let nom = nomFichier(rows[i], map);
        if (used[nom]) { used[nom]++; nom = nom.replace(/\.jpg$/, `_${used[nom]}.jpg`); } else used[nom] = 1;
        const f = photosTriees[i];
        if (vide(f)) continue;
        items.push({ name: nom, get: async () => new Blob([await versJpg(f)], { type: "image/jpeg" }) });
      }
      await downloadFiles(items, (d, n) => setZipping(`Téléchargement ${d}/${n}…`));
      toast.success(`${total} photos renommées enregistrées une à une.`);
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Échec du téléchargement");
    } finally { setZipping(null); }
  };

  const imprimer = (liste: (number | null)[]) => {
    const manquants = liste.filter((i): i is number => i !== null && !!cands[i] && missingFiche(withDefaults(manual[cands[i].key])).length > 0).length;
    if (manquants > 0 && !window.confirm(`${manquants} fiche(s) ont encore des renseignements non remplis (pièce d'état civil, parents…). Tirer quand même ?`)) return;
    return imprimerHtml(liste.map(i => ficheHtml(i === null ? null : learner(i), options, photoUrl(i))).join(""));
  };

  const pm = photoMsg(photos.filter(f => !vide(f)).length);
  const max = Math.max(n, photosTriees.length);

  return (
    <div className="space-y-6">
      {fixedList ? (
        <section className="rounded-md border bg-muted/30 p-3 flex flex-wrap items-center gap-3">
          <div className="flex-1 min-w-[220px]">
            <h2 className="font-semibold">Liste de la classe</h2>
            <p className="text-sm text-muted-foreground">
              {dbCount === null ? "Chargement…" : dbCount === 0
                ? "Aucun apprenant pour le moment : ajoutez d'abord la liste de votre classe dans l'onglet « Élèves »."
                : `${dbCount} apprenants, repris automatiquement de l'onglet « Élèves » : aucun nouvel import n'est nécessaire.`}
            </p>
          </div>
          <Button size="sm" variant="outline" onClick={() => loadFromDb()}><RefreshCw className="h-4 w-4 mr-1" />Actualiser</Button>
        </section>
      ) : (
      <section className="space-y-4">
        <div>
          <h2 className="text-lg font-semibold">Liste alphabétique des apprenants</h2>
          <p className="text-sm text-muted-foreground">PDF avec texte, Excel ou CSV. La liste sert au renommage des photos et aux fiches. Elle reste dans votre navigateur : rien n'est envoyé sur un serveur.</p>
        </div>
        <Input type="file" accept=".pdf,.xlsx,.xls,.csv" disabled={reading} onChange={e => onListFile(e.target.files?.[0])} className="max-w-md" />
        {reading && <p className="flex items-center gap-2 text-sm text-muted-foreground"><Loader2 className="h-4 w-4 animate-spin" />Lecture du fichier…</p>}
        {headers.length > 0 && (
          <div className="grid gap-3 sm:grid-cols-3">
            {FIELDS.map(f => (
              <div key={f.key} className="space-y-1">
                <Label className="text-xs text-muted-foreground">{f.label}{f.optional ? " (facultatif)" : ""}</Label>
                <ColumnSelect value={map[f.key]} headers={headers} optional={f.optional} onChange={v => setMap(m => ({ ...m, [f.key]: v }))} />
              </div>
            ))}
          </div>
        )}
        {listMsg && <p role="status" className={`text-sm ${listMsg.ok ? "text-green-700" : "text-destructive"}`}>{listMsg.text}</p>}
        {scopeKey && rows.length > 0 && (
          <Button size="sm" variant="outline" className="text-destructive" onClick={async () => {
            if (!window.confirm("Supprimer la liste importée de cette école ? Les photos mémorisées sont conservées.")) return;
            await clearRosterScope(schoolKey); setHeaders([]); setRows([]); setMap({ mat: "", nom: "", pre: "", nai: "", lie: "", sex: "" }); setListMsg(null); toast.success("Liste supprimée.");
          }}><Trash2 className="h-4 w-4 mr-1" />Supprimer la liste</Button>
        )}
        {rows.length > 0 && (
          <div className="max-h-48 overflow-auto border rounded-md">
            <table className="w-full text-xs">
              <thead><tr>{headers.map(h => <th key={h} className="sticky top-0 bg-card text-left px-2 py-1 whitespace-nowrap border-b">{h}</th>)}</tr></thead>
              <tbody>{rows.slice(0, 5).map((r, i) => <tr key={i}>{headers.map(h => <td key={h} className="px-2 py-1 whitespace-nowrap border-b">{String(r[h])}</td>)}</tr>)}</tbody>
            </table>
          </div>
        )}
      </section>
      )}

      <Tabs value={tab} onValueChange={setTab}>
        <TabsList className={forcedTab ? "hidden" : "h-auto flex-wrap justify-start"}>
          <TabsTrigger value="photos">1. Photos</TabsTrigger>
          <TabsTrigger value="fiche">2. Fiche scolaire</TabsTrigger>
          <TabsTrigger value="individuelle">3. Fiche d'inscription au CEP</TabsTrigger>
          <TabsTrigger value="carte">4. Carte scolaire</TabsTrigger>
        </TabsList>

        <TabsContent value="photos" className="space-y-4">
          <div className="rounded-md border bg-muted/30 p-3 space-y-2">
            <p className="text-sm"><strong>Mémoire des photos de l'école :</strong> {book.total} photo(s){n > 0 && <> · {book.matched}/{n} retrouvées pour cette liste</>}{book.busy && " · enregistrement…"}.
              <span className="text-muted-foreground"> Une photo rattachée à un apprenant est gardée sur cet appareil et réutilisée seule pour la fiche scolaire, la fiche d'inscription et la carte.</span></p>
            <div className="flex flex-wrap items-center gap-2">
              <label className="inline-flex items-center gap-2 text-sm cursor-pointer rounded-md border bg-background px-3 py-1.5 hover:bg-muted"><Upload className="h-4 w-4" />Photos déjà nommées nom_prénoms_.jpg
                <input type="file" accept="image/*" multiple className="hidden" disabled={!n} onChange={e => { importerNommees([...(e.target.files ?? [])]); e.target.value = ""; }} /></label>
              <Button size="sm" variant="outline" onClick={sauvegarder}>Sauvegarder (ZIP)</Button>
              <label className="inline-flex items-center text-sm cursor-pointer rounded-md border bg-background px-3 py-1.5 hover:bg-muted">Restaurer une sauvegarde
                <input type="file" accept=".zip" className="hidden" onChange={e => { restaurer(e.target.files?.[0]); e.target.value = ""; }} /></label>
              {book.total > 0 && <Button size="sm" variant="ghost" className="text-destructive" onClick={() => { if (window.confirm("Effacer toutes les photos mémorisées de cette école ?")) book.clear(); }}>Tout effacer</Button>}
            </div>
          </div>
          {galerie && !showImport && (
            <section className="space-y-3" aria-label="Photos de l'école">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <p className="text-sm font-medium">Photos de l'école : {book.matched} sur {cands.length} apprenants</p>
                <div className="flex flex-wrap gap-2">
                  <Button type="button" size="sm" onClick={() => { const list = cands.map((c, i) => (book.photos[c.key] ? i : -1)).filter(i => i >= 0); if (list.length) setGal({ list, pos: 0, single: false }); }}>
                    <Wand2 className="h-4 w-4 mr-1" />Retoucher toutes les photos
                  </Button>
                  <Button type="button" size="sm" variant="outline" disabled={dlGal !== null} onClick={telechargerGalerie}>
                    {dlGal ? <Loader2 className="h-4 w-4 mr-1 animate-spin" /> : <Download className="h-4 w-4 mr-1" />}{dlGal ?? "Télécharger toutes (une à une)"}
                  </Button>
                  <Button type="button" size="sm" variant="ghost" onClick={() => setShowImport(true)}>Importer une nouvelle série de photos</Button>
                </div>
              </div>
              <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 md:grid-cols-4">
                {cands.map((c, ci) => {
                  const f = book.photos[c.key];
                  return (
                    <div key={c.key} className="rounded-lg border bg-card p-2 space-y-2">
                      <div className="w-full overflow-hidden rounded bg-muted" style={{ aspectRatio: "3.5 / 4.5" }}>
                        {f ? <img src={urlOf(f)} alt={`${c.nom} ${c.prenoms}`} className="h-full w-full object-cover" loading="lazy" />
                          : <div className="grid h-full place-items-center text-xs text-muted-foreground">Pas de photo</div>}
                      </div>
                      <p className="text-xs font-medium leading-tight break-words">{c.nom} {c.prenoms}</p>
                      {f && <Button type="button" size="sm" variant="secondary" className="h-8 w-full text-xs" onClick={() => telechargerUne(f, nomGalerie(ci))}><Download className="h-3.5 w-3.5 mr-1" />Télécharger</Button>}
                      {f && <Button type="button" size="sm" variant="outline" className="h-8 w-full text-xs" onClick={() => setGal({ list: [cands.indexOf(c)], pos: 0, single: true })}><Wand2 className="h-3.5 w-3.5 mr-1" />Retoucher</Button>}
                      <label className="flex w-full cursor-pointer items-center justify-center gap-1 rounded-md border bg-background px-2 py-1.5 text-xs hover:bg-muted">
                        <Upload className="h-3.5 w-3.5" />{f ? "Remplacer" : "Ajouter"}
                        <input type="file" accept="image/*" className="hidden" onChange={async e => {
                          const el = e.target, file = el.files?.[0]; if (!file) return;
                          try { await book.put(c, await enMemoire(file)); toast.success(`Photo ${f ? "remplacée" : "ajoutée"} : ${c.nom} ${c.prenoms}.`); }
                          catch (err) { toast.error(err instanceof Error ? err.message : "Photo illisible"); }
                          el.value = "";
                        }} />
                      </label>
                    </div>
                  );
                })}
              </div>
            </section>
          )}
          {gal && (() => {
            const c = cands[gal.list[gal.pos]], f = c ? book.photos[c.key] : undefined;
            const nx = gal.pos + 1 < gal.list.length ? book.photos[cands[gal.list[gal.pos + 1]]?.key] : null;
            const nav = gal.single ? undefined : {
              pos: gal.pos, total: gal.list.length,
              onPrev: gal.pos > 0 ? () => setGal(g => (g && g.pos > 0 ? { ...g, pos: g.pos - 1 } : g)) : undefined,
              onNext: () => setGal(g => (g && g.pos + 1 < g.list.length ? { ...g, pos: g.pos + 1 } : null)),
            };
            return <PhotoEditor file={f ?? null} nav={nav} suivante={nx ?? null} onClose={() => setGal(null)}
              onDone={async nf => { if (c) { try { await book.put(c, nf); } catch (e) { toast.error(e instanceof Error ? e.message : "Enregistrement impossible"); } } }} />;
          })()}
          {galerie && showImport && <div className="flex justify-between items-center gap-2 rounded-md border bg-muted/30 p-2"><span className="text-sm">Nouvelle série de photos</span><Button type="button" size="sm" variant="outline" onClick={() => setShowImport(false)}>← Revenir aux photos de l'école</Button></div>}
          {(!galerie || showImport) && (
            <>
          <div className="grid gap-4 sm:grid-cols-2">
            <div className="space-y-1">
              <Label>Photos : elles sont distribuées sur les noms dans l'ordre où vous les choisissez</Label>
              <Input type="file" accept="image/*" multiple onChange={async e => { const el = e.target; await ajouterPhotos([...(el.files ?? [])]); el.value = ""; }} />
              <p className="text-xs text-muted-foreground">Chaque nouvelle sélection s'ajoute à la suite. Sur ordinateur, le navigateur peut ranger les fichiers par ordre alphabétique : choisissez-les alors un par un, ou corrigez l'ordre avec les flèches ▲ ▼ du tableau (ou ajoutez une photo directement à la position voulue).</p>
            </div>
            <div className="space-y-1 sm:col-span-2 rounded-md border p-3">
              <Label>Autre façon d'ajouter : une seule photo, à une position précise</Label>
              <div className="flex flex-wrap items-center gap-2">
                <span className="text-sm">Position</span>
                <input type="number" inputMode="numeric" min={1} value={insPos} placeholder={String(photos.length + 1)} aria-label="Position de la photo à ajouter"
                  className="h-9 w-20 rounded-md border border-input bg-background px-2 text-sm" onChange={e => setInsPos(e.target.value)} />
                <label className="inline-flex items-center gap-2 text-sm cursor-pointer rounded-md border bg-background px-3 py-1.5 hover:bg-muted"><Upload className="h-4 w-4" />Choisir la photo
                  <input type="file" accept="image/*" className="hidden" onChange={async e => { const el = e.target; await ajouterEnPosition(el.files?.[0]); el.value = ""; }} /></label>
              </div>
              <p className="text-xs text-muted-foreground">La photo prend exactement cette place (1 = devant le premier nom ; si les photos précédentes manquent encore, des emplacements vides sont réservés et se remplissent ensuite avec les prochaines photos ajoutées). Sans numéro, elle est ajoutée à la fin.</p>
            </div>
            <div className="space-y-1">
              <Label>Réorganiser</Label>
              <div className="flex flex-wrap gap-2">
                <Button type="button" size="sm" variant="outline" disabled={!photos.length} onClick={() => setPhotos(p => trierPhotos(p.filter(f => !vide(f)), "nom"))}>Trier par nom de fichier</Button>
                <Button type="button" size="sm" variant="outline" disabled={!photos.length} onClick={() => setPhotos(p => trierPhotos(p.filter(f => !vide(f)), "date"))}>Trier par date</Button>
                <Button type="button" size="sm" variant="ghost" className="text-destructive" disabled={!photos.length} onClick={() => { if (window.confirm("Vider la sélection de photos ?")) setPhotos([]); }}>Vider la sélection</Button>
              </div>
              <Label className="pt-2 block">Photo d'identité</Label>
              <div className="flex flex-wrap items-center gap-2">
                <Button type="button" size="sm" disabled={!photos.some(f => !vide(f))} onClick={lancerRevue}>
                  <Wand2 className="h-4 w-4 mr-1" />Retoucher les photos une par une (fond blanc + 3,5 × 4,5 cm)
                </Button>
              </div>
            </div>
          </div>
          {pm && <p role="status" className={`text-sm ${pm.ok ? "text-green-700" : "text-destructive"}`}>{pm.text}</p>}
          {max > 0 && (
            <div className="max-h-96 overflow-auto border rounded-md">
              <table className="w-full text-sm">
                <thead><tr className="text-left"><th className="px-2 py-1">N° du nom</th><th className="px-2 py-1">Photo</th><th className="px-2 py-1">Déplacer la photo</th><th className="px-2 py-1">Nouveau nom</th></tr></thead>
                <tbody>
                  {Array.from({ length: max }, (_, i) => {
                    const r = rows[i], f = photosTriees[i];
                    return (
                      <tr key={i} className="border-t">
                        <td className="px-2 py-1">{i + 1}</td>
                        <td className="px-2 py-1">{f && !vide(f) ? <img src={urlOf(f)} alt="" className="h-9 rounded" /> : "—"}</td>
                        <td className="px-2 py-1">{f && vide(f) ? (
                          <div className="flex flex-wrap items-center gap-2"><span className="text-xs text-muted-foreground">Emplacement vide (en attente d'une photo)</span>
                            <Button type="button" size="sm" variant="ghost" className="h-8 text-xs" onClick={() => setPhotos(p => p.filter((_, k) => k !== i))}>Retirer l'emplacement</Button></div>
                        ) : f ? (
                          <div className="flex flex-wrap items-center gap-1">
                            <Button type="button" size="icon" variant="outline" className="h-8 w-8" title="Monter d'une place" aria-label={`Monter la photo ${i + 1}`} disabled={i === 0} onClick={() => deplacerPhoto(i, i)}><ArrowUp className="h-4 w-4" /></Button>
                            <Button type="button" size="icon" variant="outline" className="h-8 w-8" title="Descendre d'une place" aria-label={`Descendre la photo ${i + 1}`} disabled={i >= photos.length - 1} onClick={() => deplacerPhoto(i, i + 2)}><ArrowDown className="h-4 w-4" /></Button>
                            <Button type="button" size="sm" variant="outline" className="h-8 text-xs" onClick={() => setEditIdx(i)}><Wand2 className="h-3.5 w-3.5 mr-1" />Retoucher</Button>
                            {r && <Button type="button" size="sm" variant="secondary" className="h-8 text-xs" onClick={() => telechargerUne(f, nomFichier(r, map))}><Download className="h-3.5 w-3.5 mr-1" />Télécharger</Button>}
                            <span className="text-xs text-muted-foreground truncate max-w-[8rem]">{f.name}</span>
                          </div>
                        ) : <span className="text-destructive">manquante</span>}</td>
                        <td className="px-2 py-1">{r ? nomFichier(r, map) : <span className="text-destructive">pas d'apprenant</span>}</td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
          {photos.some(f => !vide(f)) && cands.length > 0 && <Button variant={pm && !pm.ok ? "outline" : "default"} disabled={book.busy} onClick={() => memoriser(true)} className="mr-2">{pm && !pm.ok ? "Mémoriser quand même" : "Mémoriser ces photos"}</Button>}
          <Button onClick={telechargerZip} disabled={!n || !photos.length || zipping !== null}>
            {zipping ? <Loader2 className="h-4 w-4 mr-2 animate-spin" /> : <Download className="h-4 w-4 mr-2" />}
            {zipping ?? "Télécharger toutes les photos renommées (une à une)"}
          </Button>
            </>
          )}
          {(() => {
            const idx = revueIdx ?? editIdx;
            const raw = idx !== null && photos[idx] && !vide(photos[idx]) ? photos[idx] : null;
            const rawNx = review && review.pos + 1 < review.list.length ? photos[review.list[review.pos + 1]] : null;
            preparer(raw); preparer(rawNx);
            const f = raw ? (normRef.current.get(raw) ?? null) : null;
            const nx = rawNx && !vide(rawNx) ? (normRef.current.get(rawNx) ?? null) : null;
            return <PhotoEditor file={f} nav={revueNav} suivante={nx} onClose={() => { setEditIdx(null); setReview(null); }}
              onDone={nf => { const i = idx; setPhotos(p => p.map((x, j) => (j === i ? nf : x))); }} />;
          })()}
        </TabsContent>

        <TabsContent value="carte">
          <CarteTab autofill={autofill.autofill_carte_scolaire} remoteSign={!!scopeKey} fixedList={fixedList} rows={rows} map={map} headers={headers} cands={cands} photos={book.photos} urlOf={urlOf} setRows={setRowsSaved}
            putPhoto={(c, f) => book.put(c, f)} putMany={book.putMany} removePhoto={book.remove}
            importList={onListFile} setMap={setMap} reading={reading} listMsg={listMsg}
            schoolName={ecole} schoolKey={schoolKey} annee={year} />
        </TabsContent>

        <TabsContent value="individuelle">
          <InscriptionTab autofill={autofill.autofill_fiche_inscription} photosOnly={autofill.inscription_photos_seules}
            cands={cands}
            manual={manual}
            setManual={setManual}
            applyAll={applyAll}
            common={common}
            setCommon={setCommon}
            ecole={ecole}
            statut={statut}
            onStatut={changeStatut}
            session={examYear(year)}
            photos={book.photos}
            setPhotos={book.setPhotos}
            urlOf={urlOf}
            schoolKey={schoolKey}
          />
        </TabsContent>

        <TabsContent value="fiche" className="space-y-4">
          <div className="grid gap-4 sm:grid-cols-3">
            <div className="space-y-1 sm:col-span-2"><Label>École</Label><Input value={ecole} onChange={e => setEcole(e.target.value)} /></div>
            <div className="space-y-1"><Label>Délivrée le</Label><Input value={dateFiche} onChange={e => setDateFiche(e.target.value)} /></div>
          </div>

          <label className="flex items-start gap-2 text-sm">
            <input type="checkbox" className="mt-1" checked={scolariteComplete} onChange={e => setScolariteComplete(e.target.checked)} />
            <span>Remplir aussi l'école maternelle (1ère et 2ème année) avec l'école, le matricule et les dates. <span className="text-muted-foreground">(Du CI au CM1, ces cases sont toujours remplies automatiquement.)</span></span>
          </label>
          <p className="text-sm text-muted-foreground">
            Du CI au CM1, la plateforme écrit l'école, le matricule et les dates. Les moyennes ne sont jamais remplies automatiquement : saisissez-les à la main pour chaque élève (« Moyennes des classes passées »).
            {rows.length > 0 && moyDetectees.length > 0 && <> Si votre liste contient des colonnes de moyennes, elles sont reprises : <strong>{moyDetectees.join(", ")}</strong>.</>}
          </p>

          <details className="text-sm">
            <summary className="cursor-pointer">Dates des classes (modifiables)</summary>
            <table className="mt-2 text-sm">
              <tbody>
                {niveaux.map((nv, i) => (
                  <tr key={nv.k}>
                    <td className="pr-3">{nv.k}</td>
                    <td className="pr-2 py-0.5"><Input className="h-8 w-32" value={nv.du} onChange={e => setNiveaux(a => a.map((x, j) => j === i ? { ...x, du: e.target.value } : x))} /></td>
                    <td className="py-0.5"><Input className="h-8 w-32" value={nv.au} onChange={e => setNiveaux(a => a.map((x, j) => j === i ? { ...x, au: e.target.value } : x))} /></td>
                  </tr>
                ))}
              </tbody>
            </table>
          </details>

          <label className="flex items-center gap-2 text-sm"><input type="checkbox" checked={usePhoto} onChange={e => setUsePhoto(e.target.checked)} />Ajouter la photo des apprenants (reprise automatique)</label>
          {usePhoto && <p className="text-sm text-muted-foreground">Les photos sont reprises automatiquement de la mémoire de l'école ({book.matched}/{n} retrouvées). Pour en ajouter, utilisez l'onglet « 1. Photos ».</p>}

          {cands.length > 0 && (
            <div className="space-y-2">
              <h3 className="font-semibold">Renseignements à compléter avant de tirer les fiches</h3>
              <p className="text-xs text-muted-foreground">Remplis automatiquement : école, nom et prénoms, date et lieu de naissance, matricule et dates. Les informations ci-dessous ne figurent pas dans la liste : saisissez-les ici (conservées sur cet appareil).</p>
              {cands.map(c => {
                const m = withDefaults(manual[c.key]);
                const miss = missingFiche(m);
                const set = (patch: Partial<Manual>) => setManual(c.key, patch);
                return (
                  <details key={c.key} className="rounded-md border bg-card">
                    <summary className="flex items-center gap-3 px-3 py-2 cursor-pointer">
                      <span className="font-medium flex-1">{c.nom} {c.prenoms}</span>
                      {miss.length === 0 ? <span className="inline-flex items-center gap-1 text-xs text-green-700"><CheckCircle2 className="h-4 w-4" />Complet</span> : <span className="text-xs text-amber-700">{miss.length} à remplir</span>}
                    </summary>
                    <div className="border-t p-3 grid gap-3 sm:grid-cols-2">
                      {([
                        ["piece", "Nature de la pièce d'état civil (numéro, date, lieu)"],
                        ["pere", "Nom et prénoms du père ou tuteur"],
                        ["profPere", "Profession, domicile du père ou tuteur"],
                        ["mere", "Nom et prénoms de la mère"],
                        ["profMere", "Profession, domicile de la mère"],
                        ["tuteur", "Personne s'occupant de l'enfant"],
                      ] as [keyof Manual, string][]).map(([k, label]) => (
                        <div key={k} className="space-y-1">
                          <Label className="text-xs text-muted-foreground">{label}</Label>
                          <Input className="h-9" value={m[k] as string} onChange={e => set({ [k]: e.target.value } as Partial<Manual>)} />
                        </div>
                      ))}
                      <details className="sm:col-span-2 text-sm">
                        <summary className="cursor-pointer text-muted-foreground">Moyennes des classes passées (à saisir à la main)</summary>
                        <div className="mt-2 grid grid-cols-4 gap-2">
                          {niveaux.slice(0, CM2_INDEX).map((nv, k) => (
                            <div key={nv.k} className="space-y-1">
                              <Label className="text-xs text-muted-foreground">{nv.k}</Label>
                              <Input className="h-8" placeholder="6,50/10" value={m.moy[k]} onChange={e => set({ moy: m.moy.map((x, j) => (j === k ? e.target.value : x)) })} />
                            </div>
                          ))}
                        </div>
                      </details>
                    </div>
                  </details>
                );
              })}
            </div>
          )}

          {n > 0 && (
            <div className="space-y-1"><Label>Aperçu de l'apprenant</Label>
              <select className={selectClass} value={Math.min(sel, n - 1)} onChange={e => setSel(+e.target.value)}>
                {rows.map((_, i) => <option key={i} value={i}>{learner(i)?.nom}</option>)}
              </select>
            </div>
          )}

          <div ref={wrapRef} className="overflow-hidden border rounded-md"><div ref={innerRef} className="fs-root" style={{ width: 937 }} dangerouslySetInnerHTML={{ __html: apercuHtml }} /></div>

          <div className="flex flex-wrap gap-2">
            <Button disabled={!n} onClick={() => imprimer(rows.map((_, i) => i))}><Printer className="h-4 w-4 mr-2" />Imprimer / PDF : toutes les fiches</Button>
            <Button variant="outline" disabled={!n} onClick={() => imprimer([Math.min(sel, n - 1)])}>Cette fiche seulement</Button>
            <Button variant="outline" onClick={() => imprimer([null])}><FileText className="h-4 w-4 mr-2" />Fiche vierge</Button>
          </div>
          <p className="text-sm text-muted-foreground">Dans la fenêtre d'impression, choisissez « Enregistrer au format PDF », marges « Aucune », échelle 100 %.</p>
        </TabsContent>
      </Tabs>
    </div>
  );
}
