import { useCallback, useEffect, useRef, useState } from "react";
import { Loader2, Wand2 } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { composer, detourer, enFichier, FRAME_AUTO, sourceOf, type Cutout, type Frame } from "@/lib/photo-id";

const PREV_W = 350, PREV_H = 450; // aperçu 3,5 × 4,5 cm

/** Retouche d'une photo d'identité : fond blanc + cadrage 3,5 × 4,5 cm, avec réglage fin du zoom et de la position. */
export default function PhotoEditor({ file, onClose, onDone }: { file: File | null; onClose: () => void; onDone: (f: File) => void }) {
  const [cut, setCut] = useState<Cutout | null>(null);
  const [frame, setFrame] = useState<Frame>(FRAME_AUTO);
  const [msg, setMsg] = useState<{ text: string; pct?: number } | null>(null);
  const [err, setErr] = useState("");
  const [saving, setSaving] = useState(false);
  const cv = useRef<HTMLCanvasElement>(null);
  const src = file ? sourceOf(file) : null;

  useEffect(() => {
    setCut(null); setFrame(FRAME_AUTO); setErr(""); setMsg(null);
    if (!src) return;
    let on = true;
    setMsg({ text: "Démarrage…", pct: 0 });
    detourer(src, (text, pct) => { if (on) setMsg({ text, pct }); })
      .then(c => { if (on) { setCut(c); setMsg(null); } })
      .catch(e => { if (on) { setErr(e instanceof Error ? e.message : "Retouche impossible"); setMsg(null); } });
    return () => { on = false; };
  }, [src]);

  const draw = useCallback(() => {
    if (!cut || !cv.current) return;
    const out = composer(cut, frame, PREV_W * 2, PREV_H * 2);
    const c = cv.current; c.width = out.width; c.height = out.height;
    c.getContext("2d")!.drawImage(out, 0, 0);
  }, [cut, frame]);
  useEffect(draw, [draw]);

  const valider = async () => {
    if (!cut || !src) return;
    setSaving(true);
    try { onDone(await enFichier(composer(cut, frame), src)); onClose(); }
    catch (e) { toast.error(e instanceof Error ? e.message : "Échec de l'enregistrement"); }
    finally { setSaving(false); }
  };
  const set = (k: keyof Frame, v: number) => setFrame(f => ({ ...f, [k]: v }));

  return (
    <Dialog open={!!file} onOpenChange={o => { if (!o && !saving) onClose(); }}>
      <DialogContent className="max-w-lg max-h-[92vh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2"><Wand2 className="h-5 w-5" />Retoucher la photo d'identité</DialogTitle>
          <DialogDescription>Fond blanc et cadrage 3,5 cm × 4,5 cm, avec les mêmes proportions pour toutes les photos : 5 mm au-dessus de la tête, visage centré.</DialogDescription>
        </DialogHeader>

        {msg && (
          <div className="rounded-md border p-4 text-sm space-y-2" role="status">
            <div className="flex items-center gap-2"><Loader2 className="h-4 w-4 animate-spin" />{msg.text}</div>
            {msg.pct !== undefined && <div className="h-2 rounded bg-muted overflow-hidden"><div className="h-full bg-primary transition-all" style={{ width: `${msg.pct}%` }} /></div>}
            <p className="text-xs text-muted-foreground">Le premier détourage télécharge le modèle (environ 40 Mo, une seule fois). Connexion Internet nécessaire ce jour-là.</p>
          </div>
        )}
        {err && <p className="text-sm text-destructive" role="alert">{err}</p>}

        {cut && (
          <div className="space-y-3">
            <div className="mx-auto rounded border bg-white shadow-sm" style={{ width: PREV_W * 0.8, aspectRatio: "3.5 / 4.5" }}>
              <canvas ref={cv} className="w-full h-full" aria-label="Aperçu de la photo retouchée" />
            </div>
            <p className="text-xs text-center text-muted-foreground">{cut.head.source === "visage" ? "Visage repéré : cadrage automatique." : "Cadrage estimé d'après la silhouette : vérifiez et ajustez si besoin."}</p>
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
            <div className="flex flex-wrap justify-end gap-2 pt-1">
              <Button variant="ghost" size="sm" onClick={() => setFrame(FRAME_AUTO)}>Cadrage automatique</Button>
              <Button variant="outline" onClick={onClose} disabled={saving}>Annuler</Button>
              <Button onClick={valider} disabled={saving}>{saving && <Loader2 className="h-4 w-4 mr-1 animate-spin" />}Valider cette photo</Button>
            </div>
          </div>
        )}
        {err && <div className="flex justify-end"><Button variant="outline" onClick={onClose}>Fermer</Button></div>}
      </DialogContent>
    </Dialog>
  );
}
