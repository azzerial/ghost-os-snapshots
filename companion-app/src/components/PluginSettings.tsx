// A plugin's settings, as declared in its code (GHOST_INT / BOOL / ENUM / Q16, grouped), read from
// the device. With Developer mode on the device they can be changed here: the device snaps the
// value to the setting's step, keeps it in range, tells the plugin and saves it, exactly as when
// it's edited on the device (Ghost menu > Plugins > <plugin> > Settings).
import { useEffect, useState } from "react";
import { pluginSettings, SET, Setting, settingReset, settingSet, SettingValue } from "../lib/link";

const Q = 65536;
const isNum = (s: Setting) => s.kind === SET.INT || s.kind === SET.Q16;
/** device value -> number shown (Q16: decimals) */
const shown = (s: Setting, v: number) => (s.kind === SET.Q16 ? v / Q : v);
const fixed = (s: Setting, v: number) => (s.kind === SET.Q16 ? (v / Q).toFixed(s.decimals) : String(v));

export function format(s: Setting, v: number, has: boolean): string {
  if (!has) return "—";
  switch (s.kind) {
    case SET.BOOL: return v ? "on" : "off";
    case SET.ENUM: return s.choices[v] ?? String(v);
    default: return fixed(s, v) + (s.unit || "");
  }
}

export default function PluginSettings({ plugin, dev, notify }: { plugin: number; dev: boolean; notify: (s: string) => void }) {
  const [list, setList] = useState<Setting[] | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState<number | null>(null);
  const [edit, setEdit] = useState<{ index: number; text: string } | null>(null);

  const load = () => pluginSettings(plugin).then((l) => { setList(l); setErr(null); }).catch((e) => setErr(String(e)));
  useEffect(() => { setList(null); load(); }, [plugin]);

  const apply = (s: Setting, r: SettingValue) =>
    setList((l) => l && l.map((x) => (x.index === s.index ? { ...x, value: r.value, hasValue: r.hasValue } : x)));
  const send = async (s: Setting, raw: number) => {
    setBusy(s.index);
    try { apply(s, await settingSet(plugin, s.index, Math.round(raw))); }
    catch (e) { notify(`${s.name}: ${e}`); }
    finally { setBusy(null); }
  };
  const reset = async (s: Setting) => {
    setBusy(s.index);
    try { apply(s, await settingReset(plugin, s.index)); }
    catch (e) { notify(`${s.name}: ${e}`); }
    finally { setBusy(null); }
  };
  const commitNumber = (s: Setting) => {
    if (!edit || edit.index !== s.index) return;
    const x = Number(edit.text.replace(",", "."));
    setEdit(null);
    if (edit.text.trim() === "" || !Number.isFinite(x)) return;
    send(s, s.kind === SET.Q16 ? x * Q : x);
  };

  if (err && !list) return <p className="muted">{err}</p>;
  if (!list) return <p className="muted">Reading settings…</p>;
  if (!list.length) return <p className="muted">This plugin has no settings.</p>;

  return (
    <>
      <table className="stable">
        <tbody>
          {list.map((s) => s.kind === SET.GROUP ? (
            <tr key={s.index} className="sgroup"><td colSpan={3}>{s.name}</td></tr>
          ) : (
            <tr key={s.index}>
              <td title={s.id}>{s.name}</td>
              <td>
                {!dev ? <b>{format(s, s.value, s.hasValue)}</b>
                : s.kind === SET.BOOL ? (
                  <input type="checkbox" checked={s.hasValue && s.value !== 0} disabled={busy === s.index}
                         onChange={(e) => send(s, e.target.checked ? 1 : 0)} />
                ) : s.kind === SET.ENUM ? (
                  <select value={s.hasValue ? s.value : ""} disabled={busy === s.index} onChange={(e) => send(s, Number(e.target.value))}>
                    {!s.hasValue && <option value="">—</option>}
                    {s.choices.map((c, i) => <option key={i} value={i}>{c}</option>)}
                  </select>
                ) : isNum(s) ? (
                  <span className="snum">
                    <input type="number" disabled={busy === s.index}
                           min={shown(s, s.min)} max={shown(s, s.max)} step={shown(s, s.step)}
                           value={edit?.index === s.index ? edit.text : s.hasValue ? fixed(s, s.value) : ""}
                           placeholder="—"
                           onChange={(e) => setEdit({ index: s.index, text: e.target.value })}
                           onBlur={() => commitNumber(s)}
                           onKeyDown={(e) => { if (e.key === "Enter") commitNumber(s); if (e.key === "Escape") setEdit(null); }} />
                    {s.unit && <span className="muted">{s.unit}</span>}
                    <span className="muted small">{fixed(s, s.min)}…{fixed(s, s.max)}</span>
                  </span>
                ) : <b>{format(s, s.value, s.hasValue)}</b>}
              </td>
              <td className="acts">
                {dev && (
                  <button className="small ghost" disabled={busy === s.index || (s.hasDefault ? s.hasValue && s.value === s.default : !s.hasValue)}
                          title={s.hasDefault ? `Back to the default: ${format(s, s.default, true)}` : "Back to no value"}
                          onClick={() => reset(s)}>Default</button>
                )}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      <div className="toolbar left">
        <button className="small" onClick={load}>Refresh</button>
        <span className="muted">{dev ? "Changes apply on the device at once and are saved there." :
          "Read only. To change them from here, turn on Developer mode on the device (Settings > Companion app)."}</span>
      </div>
    </>
  );
}
