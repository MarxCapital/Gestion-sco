import { useCallback, useEffect, useRef, useState, type PointerEvent } from "react";
import { Check, Loader2, Wand2 } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { composer, descr, detourer, silhouetteSansFond, prechauffer, tailleSortie, enFichier, FRAME_AUTO, sourceOf, type Cutout, type Frame } from "@/lib/photo-id";

const PREV_W = 350, PREV_H = 450; // aperçu 3,5 × 4,5 cm

/** Retouche d'une photo d'identité : fond blanc + cadrage 3,5 × 4,5 cm, avec réglage fin du zoom et de la position. */
/** nav : mode « une photo après l'autre » (retouche de toute la liste) avec Précédent / Passer / Enregistrer et suivant. */
export interface Nav { pos: number; total: number; onPrev?: () => void; onNext: () => void }
export default function PhotoEditor({ file, onClose, onDone, nav, suivante }: { file: File | null; onClose: () => void; onDone: (f: File) => void; nav?: Nav; suivante?: File | null }) {
  const [cut, setCut] = useState<Cutout | null>(null);
  const [frame, setFrame] = useState<Frame>(FRAME_AUTO);
  const [msg, setMsg] = useState<{ text: string; pct?: number } | null>(null);
  const [err, setErr] = useState("");
  const [saving, setSaving] = useState(false);
  const cv = useRef<HTMLCanvasElement>(null);
  // Placement manuel de la tête : on touche le sommet des cheveux, puis le menton.
  const [manual, setManual] = useState<null | { top?: { x: number; y: number } }>(null);
  const mcv = useRef<HTMLCanvasElement>(null);
  const src = file ? sourceOf(file) : null;

  const [relance, setRelance] = useState(0); // >0 : on refait avec le détourage précis
  useEffect(() => { setRelance(0); }, [src]);
  useEffect(() => {
    setCut(null); setFrame(FRAME_AUTO); setErr(""); setMsg(null); setManual(null);
    if (!src) return;
    let on = true;
    setMsg({ text: "Démarrage…", pct: 0 });
    detourer(src, (text, pct) => { if (on) setMsg({ text, pct }); }, relance > 0 ? "precis" : "rapide")
      .then(c => { if (on) { setCut(c); setMsg(null); } })
      .catch(e => { if (on) { setErr(descr(e)); setMsg(null); } });
    return () => { on = false; };
  }, [src, relance]);

  // Pendant que vous réglez cette photo, la suivante est préparée en arrière-plan (une seule à la fois, et seulement quand celle-ci est prête).
  useEffect(() => { if (cut && suivante) prechauffer(suivante); }, [cut, suivante]);

  const draw = useCallback(() => {
    if (!cut || !cv.current) return;
    const out = composer(cut, frame, PREV_W * 2, PREV_H * 2);
    const c = cv.current; c.width = out.width; c.height = out.height;
    c.getContext("2d")!.drawImage(out, 0, 0);
  }, [cut, frame]);
  useEffect(draw, [draw]);

  // Aperçu de la photo détourée (taille d'origine) pour toucher la tête
  useEffect(() => {
    if (!manual || !cut || !mcv.current) return;
    const k = 320 / cut.canvas.width, c = mcv.current; c.width = 320; c.height = Math.round(cut.canvas.height * k);
    const x = c.getContext("2d")!; x.fillStyle = "#fff"; x.fillRect(0, 0, c.width, c.height); x.drawImage(cut.canvas, 0, 0, c.width, c.height);
    if (manual.top) { x.strokeStyle = "#e11d48"; x.lineWidth = 2; x.beginPath(); x.moveTo(0, manual.top.y * k); x.lineTo(c.width, manual.top.y * k); x.stroke(); }
  }, [manual, cut]);
  const toucher = (e: PointerEvent<HTMLCanvasElement>) => {
    if (!cut || !manual) return;
    const r = e.currentTarget.getBoundingClientRect(), k = cut.canvas.width / r.width;
    const pt = { x: (e.clientX - r.left) * k, y: (e.clientY - r.top) * k };
    if (!manual.top) { setManual({ top: pt }); return; }
    const top = Math.min(manual.top.y, pt.y), chin = Math.max(manual.top.y, pt.y);
    if (chin - top < 20) { toast.error("Les deux points sont trop proches."); return; }
    setCut({ ...cut, head: { top, chin, cx: (manual.top.x + pt.x) / 2, source: "visage" }, note: "" });
    setFrame(FRAME_AUTO); setManual(null);
  };

  const valider = async () => {
    if (!cut || !src) return;
    setSaving(true);
    try { const t = tailleSortie(cut, frame); onDone(await enFichier(composer(cut, frame, t.w, t.h), src, t.dpi)); if (nav) nav.onNext(); else onClose(); }
    catch (e) { toast.error(e instanceof Error ? e.message : "Échec de l'enregistrement"); }
    finally { setSaving(false); }
  };
  const set = (k: keyof Frame, v: number) => setFrame(f => ({ ...f, [k]: v }));

  return (
    <Dialog open={!!file} onOpenChange={o => { if (!o && !saving) onClose(); }}>
      <DialogContent className="max-w-lg max-h-[92vh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2"><Wand2 className="h-5 w-5" />Retoucher la photo d'identité{nav && <span className="ml-auto text-sm font-normal text-muted-foreground">Photo {nav.pos + 1} sur {nav.total}</span>}</DialogTitle>
          <DialogDescription>Fond blanc et cadrage 3,5 cm × 4,5 cm, avec les mêmes proportions pour toutes les photos : 5 mm au-dessus de la tête, visage centré.</DialogDescription>
        </DialogHeader>

        {msg && (
          <div className="rounded-md border p-4 text-sm space-y-2" role="status">
            <div className="flex items-center gap-2"><Loader2 className="h-4 w-4 animate-spin" />{msg.text}</div>
            {msg.pct !== undefined && <div className="h-2 rounded bg-muted overflow-hidden"><div className="h-full bg-primary transition-all" style={{ width: `${msg.pct}%` }} /></div>}
            <p className="text-xs text-muted-foreground">Le premier détourage télécharge un petit modèle (une seule fois) ; connexion Internet nécessaire ce jour-là. Sur une connexion lente, cela peut prendre quelques minutes.</p>
          </div>
        )}
        {err && <p className="text-sm text-destructive" role="alert">{err}</p>}

        {cut && manual && (
          <div className="space-y-2">
            <p className="text-sm font-medium">{manual.top ? "2. Touchez le bas du menton." : "1. Touchez le sommet des cheveux."}</p>
            <canvas ref={mcv} onPointerDown={toucher} className="mx-auto max-w-full touch-none rounded border cursor-crosshair" aria-label="Touchez la photo" />
            <div className="flex justify-end"><Button variant="ghost" size="sm" onClick={() => setManual(null)}>Annuler</Button></div>
          </div>
        )}
        {cut && !manual && (
          <div className="space-y-3">
            <div className="mx-auto rounded border bg-white shadow-sm" style={{ width: "min(" + PREV_W * 0.7 + "px, 55vw)", aspectRatio: "3.5 / 4.5" }}>
              <canvas ref={cv} className="w-full h-full" aria-label="Aperçu de la photo retouchée" />
            </div>
            <p className="text-xs text-center text-muted-foreground">{cut.head.source === "visage" ? "Cadrage automatique." : `Visage non reconnu${cut.note ? ` (${cut.note})` : ""} : cadrage estimé d'après la silhouette. Vérifiez, ou placez la tête vous-même.`}</p>
            <div className="flex flex-wrap justify-center gap-2">
              <Button size="sm" variant="outline" onClick={() => setManual({})}>Placer la tête moi-même</Button>
              {cut.mode === "rapide" && <Button size="sm" variant="outline" onClick={() => { if (window.confirm("Détourage précis : meilleur sur les cheveux, mais plus lent et il télécharge un gros modèle (environ 80 Mo) la première fois. Continuer ?")) setRelance(r => r + 1); }}>Détourage plus précis</Button>}
              <Button size="sm" variant="outline" onClick={() => { setCut(c => (c ? { ...c, canvas: c.base, head: silhouetteSansFond(c) } : c)); setFrame(FRAME_AUTO); toast.info("Fond d'origine conservé : placez la tête avec « Placer la tête moi-même »."); }}>Garder le fond d'origine</Button>
            </div>
            {([
              ["zoom", "Zoom", 0.7, 1.5, 0.01, (v: number) => `${Math.round(v * 100)} %`],
              ["dx", "Gauche ◄ ► Droite", -0.25, 0.25, 0.005, (v: number) => `${v > 0 ? "+" : ""}${(v * 35).toFixed(1)} mm`],
              ["dy", "Haut ▲ ▼ Bas", -0.25, 0.25, 0.005, (v: number) => `${v > 0 ? "+" : ""}${(v * 45).toFixed(1)} mm`],
            ] as const).map(([k, label, min, max, step, fmt]) => (
              <label key={k} className="block text-sm">
                <span className="flex justify-between"><span>{label}</span><span className="text-muted-foreground">{fmt(frame[k])}</span></span>
                <input type="range" className="w-full" min={min} max={max} step={step} value={frame[k]} onChange={e => set(k, Number(e.target.value))} />
              </label>
            ))}
            {/* Barre toujours visible en bas de l'écran (même quand les réglages font défiler la fenêtre) */}
            <div className="sticky bottom-0 -mx-6 -mb-6 flex flex-wrap items-center justify-end gap-2 border-t bg-background px-6 py-3 shadow-[0_-4px_8px_rgba(0,0,0,0.06)]">
              <Button variant="ghost" size="sm" onClick={() => setFrame(FRAME_AUTO)}>Réinitialiser</Button>
              {nav ? (
                <>
                  {nav.onPrev && <Button variant="outline" onClick={nav.onPrev} disabled={saving}>Précédent</Button>}
                  <Button variant="outline" onClick={nav.onNext} disabled={saving}>Passer</Button>
                </>
              ) : <Button variant="outline" onClick={onClose} disabled={saving}>Annuler</Button>}
              <Button onClick={valider} disabled={saving} className="min-w-[10rem]">{saving ? <Loader2 className="h-4 w-4 mr-1 animate-spin" /> : <Check className="h-4 w-4 mr-1" />}{nav ? (nav.pos + 1 >= nav.total ? "Enregistrer et terminer" : "Enregistrer et suivant") : "Enregistrer la photo"}</Button>
            </div>
          </div>
        )}
        {err && <div className="flex justify-end gap-2">{nav?.onPrev && <Button variant="outline" onClick={nav.onPrev}>Précédent</Button>}{nav ? <Button onClick={nav.onNext}>{nav.pos + 1 >= nav.total ? "Terminer" : "Photo suivante"}</Button> : <Button variant="outline" onClick={onClose}>Fermer</Button>}</div>}
      </DialogContent>
    </Dialog>
  );
}
