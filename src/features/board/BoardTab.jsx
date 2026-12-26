import { useState, useEffect, useMemo, useCallback, useId, useRef, memo } from "react";
import { supabase } from "../../supabaseClient";
import { useDialog } from "../../useDialog";
import { STATUS_COLORS, STATUS_LIGHT, ESTADOS, DEFAULT_TASK_TYPES } from "../../constants";
import { calcAporte } from "../../lib/aporte";
import { buildSuperLinkRows } from "../../lib/superTaskLinks";
import { tomarSesion } from "../../lib/sesion";
import { getColombiaNow } from "../../lib/format";
import { readCustomFieldValue } from "../../lib/customFields";
import { buildKrTitleMap, resolveKrTitle } from "../../lib/krTitle";
import { hasUnsavedChanges } from "../../lib/hasUnsavedChanges";
import { resolveTaskDrop } from "../../lib/boardDrag";
import TaskForm from "./TaskForm";
import { useToast } from "../../ui/Toast";
import { useConfirm } from "../../ui/ConfirmDialog";
import { useTaskHistory } from "../../hooks/useTaskHistory";

const emptyTask = (id) => ({
  id,
  createdAt: getColombiaNow(),
  indicator: "",
  indicators: [],
  title: "",
  startDate: "",
  endDate: "",
  estimatedTime: 5,
  type: "Operativa",
  status: "Sin iniciar",
  validationClose: null,
  extProgress1: "",
  extProgress2: "",
  difficulty: 5,
  strategicValue: 5,
  aporteSnapshot: null,
  expectedDelivery: "",
  responsible: "",
  comments: "",
  progressPercent: 0,
  subtasks: [],
  dependentTask: "",
  finalizedAt: null,
  dimensionValues: {},
  krId: null,
  sprintId: null,
  customFields: {},
  updatedAt: null,
  closedAt: null,
  lastModifiedBy: '',
});

// ─── TaskCard ──────────────────────────────────────────────
// Compact, card-friendly rendering for a custom field value.
function formatCardCustomField(def, task) {
  const v = readCustomFieldValue(def, task);
  if (v === undefined || v === null || v === '') return null;
  if (def.type === 'multiselect' && Array.isArray(v)) {
    if (!v.length) return null;
    return v.join(', ');
  }
  if (def.type === 'subitems' && Array.isArray(v)) {
    if (!v.length) return null;
    const done = v.filter(i => i.done).length;
    return `☑ ${done}/${v.length}`;
  }
  if (def.type === 'date' && typeof v === 'string') return v;
  if (def.type === 'textarea') {
    const s = String(v);
    return s.length > 60 ? s.slice(0, 60) + '…' : s;
  }
  return String(v);
}

// Wrapper that binds a stable click handler per task so the memoized
// TaskCard doesn't re-render when the parent recreates its arrow.
const TaskCardWithClick = memo(function TaskCardWithClick({ task, openEdit, customFieldDefs, krTitle }) {
  const onClick = useMemo(() => () => openEdit(task), [openEdit, task]);
  return <TaskCard task={task} onClick={onClick} customFieldDefs={customFieldDefs} krTitle={krTitle} />;
});

// Memoized: avoids re-rendering every card when an unrelated piece of state
// changes (kanban with hundreds of cards × dozens of defs would otherwise
// run formatCardCustomField on every keystroke).
const TaskCard = memo(function TaskCard({ task, onClick, customFieldDefs = [], krTitle = null }) {
  const sc = STATUS_COLORS[task.status] || "#888";
  const sl = STATUS_LIGHT[task.status] || "#eee";
  const prog = task.type === "Otra" ? null : task.progressPercent;
  const aporteVal = task.type !== "Otra"
    ? (task.aporteSnapshot != null ? task.aporteSnapshot : "—")
    : null;
  return (
    <div
      onClick={onClick}
      style={{
        background: "#ffffff",
        border: "1px solid rgba(84,44,156,0.1)",
        borderLeft: `4px solid ${sc}`,
        borderRadius: 10,
        padding: "12px 14px",
        cursor: "pointer",
        transition: "all 0.2s ease",
        marginBottom: 8,
        animation: "fadeInUp 0.3s ease",
        boxShadow: "0 1px 6px rgba(0,0,0,0.06)",
      }}
      onMouseEnter={(e) => { e.currentTarget.style.transform = "translateY(-2px)"; e.currentTarget.style.boxShadow = "0 6px 20px rgba(84,44,156,0.14)"; e.currentTarget.style.borderColor = sc; }}
      onMouseLeave={(e) => { e.currentTarget.style.transform = "translateY(0)"; e.currentTarget.style.boxShadow = "0 1px 6px rgba(0,0,0,0.06)"; e.currentTarget.style.borderColor = "rgba(84,44,156,0.1)"; e.currentTarget.style.borderLeftColor = sc; }}
    >
      {aporteVal !== null && (
        <div style={{ background: "linear-gradient(135deg, #ec6c04, #f07d1e)", borderRadius: 8, padding: "6px 10px", marginBottom: 8, display: "flex", alignItems: "center", justifyContent: "space-between", boxShadow: "0 2px 8px rgba(236,108,4,0.25)" }}>
          <span style={{ fontSize: 9, fontWeight: 700, textTransform: "uppercase", letterSpacing: "0.1em", color: "#ffffff", opacity: 0.9 }}>Valor de Aporte</span>
          <span style={{ fontSize: 18, fontWeight: 800, color: "#ffffff", lineHeight: 1 }}>{aporteVal}</span>
        </div>
      )}
      <div style={{ fontSize: 10, color: "#969696", marginBottom: 3 }}>#{task.id}</div>
      <div style={{ fontSize: 13, fontWeight: 600, color: "#2d2d2d", marginBottom: 8, lineHeight: 1.35, wordBreak: "break-word" }}>
        {task.title || "(Sin título)"}
      </div>
      {krTitle && (
        <div title={krTitle} style={{ display: "flex", alignItems: "center", gap: 4, fontSize: 10, color: "#542c9c", fontWeight: 500, marginBottom: 8 }}>
          <span aria-hidden="true" style={{ flexShrink: 0 }}>🎯</span>
          <span style={{ flex: 1, minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{krTitle}</span>
        </div>
      )}
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8 }}>
        <span style={{
          fontSize: 10, fontWeight: 700, padding: "3px 9px", borderRadius: 20,
          background: sl, color: sc, whiteSpace: "nowrap", letterSpacing: "0.05em",
        }}>{task.status}</span>
        {prog !== null && (
          <div style={{ display: "flex", alignItems: "center", gap: 5, flex: 1, justifyContent: "flex-end" }}>
            <div style={{ flex: 1, height: 5, background: "#f0f0f0", borderRadius: 3, maxWidth: 70 }}>
              <div style={{ width: `${Math.min(100, prog)}%`, height: "100%", background: prog >= 100 ? "#27ae60" : "#ec6c04", borderRadius: 3, transition: "width 0.4s ease" }} />
            </div>
            <span style={{ fontSize: 10, color: "#969696" }}>{Number(prog).toFixed(0)}%</span>
          </div>
        )}
      </div>
      {task.responsible && (
        <div style={{ fontSize: 10, color: "#149cac", fontWeight: 500, marginTop: 6 }}>
          👤 {task.responsible}
        </div>
      )}
      {task.subtasks?.length > 0 && (
        <div style={{ fontSize: 10, color: "#542c9c", fontWeight: 500, marginTop: 4 }}>
          ☑ {task.subtasks.filter(s => s.done).length}/{task.subtasks.length} subtareas
        </div>
      )}
      {(() => {
        // customFieldDefs is already filtered to "shown" by BoardTab (see
        // useMemo there). Defensive double-check keeps this safe if the
        // component is reused elsewhere.
        const shown = (customFieldDefs || []).filter(d => d.show_on_card && !d.deleted_at);
        if (!shown.length) return null;
        return (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 2, marginTop: 6, paddingTop: 6, borderTop: '1px dashed #f0e8fa' }}>
            {shown.map(def => {
              const v = formatCardCustomField(def, task);
              if (v === null) return null;
              return (
                <div key={def.id} style={{ fontSize: 10, color: '#542c9c', display: 'flex', gap: 6, lineHeight: 1.3 }}>
                  <span style={{ fontWeight: 600, opacity: 0.7, flexShrink: 0 }}>{def.label}:</span>
                  <span style={{ color: '#2d2d2d', wordBreak: 'break-word' }}>{v}</span>
                </div>
              );
            })}
          </div>
        );
      })()}
    </div>
  );
});

// ─── Modal ─────────────────────────────────────────────────
// `onClose` (X, clic fuera, Escape) intenta GUARDAR la tarjeta antes de
// cerrar — decisión del dueño: salir nunca debe descartar trabajo por
// accidente. `onDiscard` es la única vía que descarta a propósito (botón
// "Descartar" del pie), y ya trae su propia confirmación si hace falta.
// `saving` (Ajuste 1/3): mientras un guardado sigue en vuelo se deshabilita
// TODO el pie (Guardar, Descartar, Eliminar) y la X, y el clic fuera del
// diálogo tampoco cierra — así un doble clic o un Escape repetido no
// disparan una segunda escritura mientras la primera no ha terminado.
function Modal({ title, onClose, onSave, onDiscard, onDelete, children, saveLabel = "Guardar", saving = false }) {
  const titleId = useId();
  const dialogRef = useDialog(onClose);
  return (
    <div style={{
      position: "fixed", inset: 0,
      background: "rgba(26,26,46,0.65)",
      backdropFilter: "blur(4px)",
      display: "flex", alignItems: "flex-start", justifyContent: "center",
      zIndex: 1000, padding: "16px", overflowY: "auto",
    }}
      onMouseDown={(e) => { if (saving) return; if (e.target === e.currentTarget) onClose?.(); }}>
      <div ref={dialogRef} role="dialog" aria-modal="true" aria-labelledby={titleId} tabIndex={-1} style={{
        background: "#ffffff",
        border: "1px solid rgba(84,44,156,0.15)",
        borderRadius: 16,
        width: "100%", maxWidth: 680,
        marginTop: 8,
        boxShadow: "0 20px 60px rgba(84,44,156,0.2)",
        overflow: "hidden",
        outline: "none",
      }}>
        <div style={{ background: "linear-gradient(135deg, #542c9c, #6e3ebf)", borderRadius: "16px 16px 0 0", padding: "16px 22px", display: "flex", justifyContent: "space-between", alignItems: "center" }}>
          <h2 id={titleId} style={{ margin: 0, fontSize: 16, fontWeight: 700, color: "#ffffff" }}>{title}</h2>
          <button onClick={onClose} disabled={saving} aria-label="Cerrar" style={{ background: "none", border: "none", color: "rgba(255,255,255,0.7)", cursor: saving ? "not-allowed" : "pointer", opacity: saving ? 0.5 : 1, fontSize: 22, lineHeight: 1 }}>×</button>
        </div>
        <div style={{ padding: "20px 22px 4px" }}>{children}</div>
        <div style={{ padding: "0 22px 20px", display: "flex", justifyContent: "space-between", alignItems: "center" }}>
          <div>
            {onDelete && (
              <button onClick={onDelete} disabled={saving} style={{
                background: "#fde8e8", border: "1px solid #f5c6c6",
                color: "#c0392b", borderRadius: 8, padding: "7px 14px", cursor: saving ? "not-allowed" : "pointer", fontSize: 12, fontWeight: 600,
                opacity: saving ? 0.6 : 1,
              }}>Eliminar tarea</button>
            )}
          </div>
          <div style={{ display: "flex", gap: 8 }}>
            <button onClick={onDiscard} disabled={saving} style={{
              background: "#f4f4f4", border: "1px solid #e0e0e0",
              color: "#666666", borderRadius: 8, padding: "7px 16px", cursor: saving ? "not-allowed" : "pointer", fontSize: 13,
              opacity: saving ? 0.6 : 1,
            }}>Descartar</button>
            <button onClick={onSave} disabled={saving} style={{
              background: "linear-gradient(135deg, #ec6c04, #f07d1e)", border: "none", color: "#ffffff",
              borderRadius: 8, padding: "9px 22px", cursor: saving ? "not-allowed" : "pointer", fontSize: 13, fontWeight: 700,
              boxShadow: "0 3px 12px rgba(236,108,4,0.35)", opacity: saving ? 0.8 : 1,
            }}>{saveLabel}</button>
          </div>
        </div>
      </div>
    </div>
  );
}

// ─── BoardTab ──────────────────────────────────────────────
// Tablero Kanban: columnas por estado, filtros, y modal de creación/edición
// (Modal + TaskForm). Dirigido 100% por props. Extraído del monolito
// (H-002, núcleo fase C).
export default function BoardTab({ tasks, createTask, updateTask, deleteTask, participants, indicators, currentUser, weights, taskTypes, dimensions, editTaskFromDep, onDepEditDone, projectId, keyResults = [], sprints = [], taskFieldDefs = [] }) {
  const toast = useToast();
  const confirm = useConfirm();
  const [modal, setModal] = useState(null);
  const [form, setForm] = useState(null);
  // Snapshot de la tarjeta al abrir el modal (vacía si es "Nueva tarea",
  // copia de la tarea si es edición). hasUnsavedChanges lo compara contra
  // `form` para saber si cerrar debe guardar/confirmar o si no hay nada que
  // perder. Referencia propia (no la de `form`): TaskForm nunca muta arreglos
  // u objetos anidados en el sitio, así que este snapshot queda intacto
  // aunque comparta contenido inicial con `form`.
  const [originalForm, setOriginalForm] = useState(null);
  const { history: taskHistory, load: loadTaskHistory, clear: clearTaskHistory } = useTaskHistory();
  const [fStatus, setFStatus] = useState("");
  const [fType, setFType] = useState("");
  const [fIndicator, setFIndicator] = useState("");
  const [fResponsible, setFResponsible] = useState("");
  const [fDateFrom, setFDateFrom] = useState("");
  const [fDateTo, setFDateTo] = useState("");
  const [search, setSearch] = useState("");
  // Super-tareas marcadas (con su peso) mientras la tarjeta todavía no existe
  // en la base — task_super_links tiene FK a tasks, así que no se puede
  // escribir ahí antes de crear la tarea. TaskSuperLinksEditor (dentro de
  // TaskForm) reporta aquí cada cambio; save() los inserta en lote justo
  // después de que createTask() confirme el id.
  const [pendingSuperLinks, setPendingSuperLinks] = useState({});
  const handlePendingSuperLinksChange = useCallback((links) => setPendingSuperLinks(links), []);
  // Arrastre nativo de tarjetas entre columnas (draggable/onDrag*, sin
  // librería — mismo patrón que las subtareas de TaskForm.jsx). Límite
  // conocido y aceptado: el arrastre nativo del navegador no responde al
  // dedo en móvil ni al teclado; ahí (y para accesibilidad) el camino sigue
  // siendo abrir la tarjeta (clic) y cambiar el Estado desde el formulario.
  const [draggedTaskId, setDraggedTaskId] = useState(null);
  const [dragOverStatus, setDragOverStatus] = useState(null);
  // Candado contra doble guardado (Ajuste 1): `saving` fuerza el re-render que
  // deshabilita el pie del modal; `savingRef` es la fuente de verdad SÍNCRONA
  // que corta la segunda llamada aunque llegue antes de que React repinte el
  // `disabled` (un segundo clic o un Escape repetido disparan su handler en el
  // mismo tick, antes de que el estado nuevo exista en el DOM).
  const [saving, setSaving] = useState(false);
  const savingRef = useRef(false);

  const openNew = () => {
    // El id se reserva al GUARDAR (ver save()), no al abrir, para no quemar ids
    // de la secuencia ni disparar trabajo en el servidor por cada formulario que
    // el usuario abre y descarta (H-014). El número definitivo aparece tras guardar.
    const empty = emptyTask(null);
    setForm(empty);
    setOriginalForm(empty);
    // Sin esto, la tarea nueva heredaba el historial de la última tarjeta
    // abierta: nadie lo limpiaba (bug reportado por el dueño). `clear()`
    // también invalida cualquier consulta de historial que siga en vuelo.
    clearTaskHistory();
    setPendingSuperLinks({});
    setModal("new");
  };
  const openEdit = (t) => {
    setForm({ ...t });
    setOriginalForm({ ...t });
    setModal(t.id);
    loadTaskHistory(t.id, projectId);
  };

  // Open edit modal when triggered from DependenciesTab
  useEffect(() => {
    if (!editTaskFromDep) return undefined;
    let active = true;
    const openFromDependencyGraph = async () => {
      setForm({ ...editTaskFromDep });
      setOriginalForm({ ...editTaskFromDep });
      setModal(editTaskFromDep.id);
      await loadTaskHistory(editTaskFromDep.id, projectId);
      if (active && onDepEditDone) onDepEditDone();
    };
    openFromDependencyGraph();
    return () => { active = false; };
  }, [editTaskFromDep, onDepEditDone, projectId, loadTaskHistory]);

  // Nueva tarjeta sin nada escrito (ni siquiera pendingSuperLinks, que vive
  // fuera de `form` porque task_super_links no admite un task_id nulo): no
  // hay nada que perder, así que cerrar no debe crear basura ni mostrar
  // errores de validación (H-0XX, decisión del dueño).
  const hasAnythingToLose = () =>
    hasUnsavedChanges(form, originalForm) ||
    (modal === "new" && Object.keys(pendingSuperLinks).length > 0);

  // Devuelve true solo si la escritura terminó de verdad (tarea creada o
  // actualizada); false en cualquier salida temprana (validación, RPC fallida,
  // createTask/updateTask rechazados). closeAttempt usa ese valor para saber
  // si vale la pena avisar con un toast (Ajuste 3).
  const save = async () => {
    // Candado (Ajuste 1): con un guardado ya en vuelo, ignora el repetido —
    // sin esto un doble clic en la X o un Escape mantenido reservaban DOS ids
    // (claim_task_id) e insertaban dos tareas duplicadas, o chocaban contra el
    // guard de concurrencia optimista de updateTask con un toast de conflicto
    // falso (la "otra persona" era la propia segunda llamada).
    if (savingRef.current) return false;
    savingRef.current = true;
    setSaving(true);
    try {
      if (!form.title.trim()) { toast("El título es obligatorio", { type: 'error' }); return false; }
      // El flag "Requerido" de los campos personalizados pintaba un asterisco y
      // no lo validaba nadie: ni el cliente ni la base (custom_fields es jsonb sin
      // CHECK). La tarea se guardaba vacía y el dato faltaba luego en informes.
      const faltantes = (taskFieldDefs || [])
        .filter(d => d.required && d.type !== 'auto' && !d.deleted_at)
        .filter(d => {
          const v = (form.customFields || {})[d.key];
          return v === undefined || v === null || v === '' || (Array.isArray(v) && v.length === 0);
        })
        .map(d => d.label || d.key);
      if (faltantes.length) {
        toast(`Falta completar: ${faltantes.join(', ')}`, { type: 'error' });
        return false;
      }
      // El modal se cerraba ANTES de escribir en la base: si el guardado
      // fallaba, la persona veía un toast de error pero la tarjeta ya se había
      // ido con todo lo escrito. Ahora el cierre es el ÚLTIMO paso, y solo
      // ocurre si la escritura confirmó éxito — si falla, el modal sigue
      // abierto con los datos intactos para reintentar.
      if (modal === "new") {
        const sigue = tomarSesion();
        // Reservar el id atómicamente recién ahora (lock-free vía SEQUENCE, H-014).
        let id = form.id;
        if (id == null) {
          // Antes, si claim_task_id fallaba se usaba `nextId` (un contador local).
          // Ese "fallback" no salvaba nada: el id ya estaba tomado y el INSERT
          // moría con 23505 clave duplicada. Preferimos parar y decirlo: fabricar
          // un id condenado al choque solo mueve el fallo a un sitio más confuso.
          let claimErr = null;
          try {
            const { data: claimedId, error } = await supabase.rpc('claim_task_id');
            if (error || claimedId == null) claimErr = error?.message || 'sin respuesta';
            else id = claimedId;
          } catch (err) {
            claimErr = err?.message || 'excepción';
          }
          if (id == null) {
            console.error('[save] claim_task_id falló:', claimErr);
            toast('No se pudo reservar el número de la tarea. Revisa tu conexión e inténtalo de nuevo.', { type: 'error' });
            return false;
          }
        }
        if (!sigue()) return false;
        const activeDimensions = Array.isArray(dimensions) && dimensions.length ? dimensions : weights;
        const newTask = { ...form, id, aporteSnapshot: parseFloat(calcAporte(form, activeDimensions).toFixed(1)) };
        const created = await createTask(newTask);
        if (!created) return false; // createTask ya avisó el error con un toast; el modal sigue abierto, nada se perdió.
        setModal(null); // la tarea ya existe en la base: recién ahora es seguro cerrar.
        // La tarea ya existe: recién ahora se puede insertar en task_super_links
        // (FK a tasks) lo que la persona marcó mientras el formulario era nuevo.
        const rows = buildSuperLinkRows(id, pendingSuperLinks);
        if (rows.length > 0 && sigue()) {
          const { error: linkErr } = await supabase.from('task_super_links').insert(rows);
          if (linkErr) {
            // La tarea recién creada NO se pierde: solo avisamos que sus
            // super-tareas no quedaron enlazadas y hay que reabrirla para reintentar.
            toast(`La tarea #${id} se creó, pero no se pudieron guardar sus super-tareas: ${linkErr.message}`, { type: 'error' });
          }
        }
        setPendingSuperLinks({});
        return true;
      } else {
        const ok = await updateTask(form);
        if (!ok) return false; // updateTask ya avisó el error (o el conflicto) con un toast; el modal sigue abierto.
        setModal(null);
        return true;
      }
    } finally {
      // SIEMPRE se libera, también si la validación no pasó o la escritura
      // falló — de lo contrario la tarjeta quedaría bloqueada para siempre.
      savingRef.current = false;
      setSaving(false);
    }
  };

  // Cierre por X, clic fuera o Escape: la decisión del dueño es que salir
  // de la tarjeta GUARDA, nunca descarta por accidente. Si no hay nada
  // escrito (tarjeta nueva sin tocar) no tiene sentido validar ni crear
  // basura: se cierra directo. Si hay algo, se intenta guardar con las
  // mismas reglas que el botón "Guardar" — save() ya deja el modal abierto
  // si la validación falla o si la escritura no se pudo confirmar.
  const closeAttempt = async () => {
    if (!hasAnythingToLose()) { setModal(null); return; }
    const guardado = await save();
    // Ajuste 3: cerrar con la X/clic fuera/Escape guardaba en silencio — nada
    // indicaba que sí se guardó. Un toast breve solo cuando de verdad había
    // algo que perder Y la escritura terminó bien (si save() dejó el modal
    // abierto por un error, ya avisó con su propio toast; no hay que sumar uno).
    if (guardado) toast('Tarjeta guardada', { type: 'success' });
  };

  // Botón "Descartar" (antes "Cancelar"): esta es la única vía que tira el
  // trabajo a propósito. Sin cambios, cierra directo; con cambios, confirma
  // antes de perderlos (useConfirm ya está en el árbol, reutilizado tal cual).
  const discard = async () => {
    if (!hasAnythingToLose()) { setModal(null); return; }
    const ok = await confirm('¿Descartar los cambios de esta tarjeta?', {
      title: 'Descartar cambios',
      confirmText: 'Descartar',
      danger: true,
    });
    if (ok) setModal(null);
  };

  const del = async () => {
    if (!(await confirm(`¿Eliminar la tarea #${form.id}?`, { title: 'Eliminar tarea', confirmText: 'Eliminar', danger: true }))) return;
    setModal(null);
    await deleteTask(form.id);
  };

  const filtered = useMemo(() => tasks.filter((t) => {
    if (fStatus && t.status !== fStatus) return false;
    if (fType && t.type !== fType) return false;
    if (fIndicator && t.indicator !== fIndicator) return false;
    if (fResponsible && t.responsible !== fResponsible) return false;
    if (!(!fDateFrom || !t.endDate || t.endDate >= fDateFrom)) return false;
    if (!(!fDateTo || !t.startDate || t.startDate <= fDateTo)) return false;
    if (search && !t.title.toLowerCase().includes(search.toLowerCase()) && !String(t.id).includes(search)) return false;
    return true;
  }), [tasks, fStatus, fType, fIndicator, fResponsible, fDateFrom, fDateTo, search]);

  const grouped = useMemo(() => {
    const g = {};
    ESTADOS.forEach((s) => (g[s] = []));
    filtered.forEach((t) => { if (g[t.status]) g[t.status].push(t); });
    return g;
  }, [filtered]);

  // Pre-filter defs marked as visible on summary cards. Stable identity
  // so React.memo on TaskCard avoids re-rendering on unrelated state changes.
  const shownTaskFieldDefs = useMemo(
    () => (taskFieldDefs || []).filter(d => d.show_on_card && !d.deleted_at),
    [taskFieldDefs]
  );

  // Mapa id -> título de los resultados clave, armado UNA vez por cambio de
  // `keyResults` (no en cada tarjeta): TaskCard está memoizada y pasarle el
  // arreglo completo rompería esa memoización en cada render de BoardTab.
  const krTitleById = useMemo(() => buildKrTitleMap(keyResults), [keyResults]);

  // ── Arrastre nativo entre columnas ──────────────────────────
  // Handlers estables (useCallback): TaskCard y TaskCardWithClick están
  // memoizados (evitan repintar cientos de tarjetas por cambios ajenos, ver
  // comentarios arriba); el arrastre en sí NO se cablea dentro de esos
  // componentes, sino en el <div> plano que envuelve cada tarjeta más abajo,
  // así que su firma de props no cambia y su memoización sigue intacta pase
  // lo que pase con draggedTaskId/dragOverStatus.
  const handleCardDragStart = useCallback((e, taskId) => {
    e.dataTransfer.effectAllowed = "move";
    e.dataTransfer.setData("text/plain", String(taskId)); // Firefox exige setData para iniciar el arrastre
    setDraggedTaskId(taskId);
  }, []);

  const handleCardDragEnd = useCallback(() => {
    setDraggedTaskId(null);
    setDragOverStatus(null);
  }, []);

  const handleColumnDragOver = useCallback((e, status) => {
    if (draggedTaskId === null) return;
    e.preventDefault(); // requerido por el navegador para permitir soltar aquí
    e.dataTransfer.dropEffect = "move";
    setDragOverStatus((prev) => (prev === status ? prev : status));
  }, [draggedTaskId]);

  const handleColumnDragLeave = useCallback((e, status) => {
    // Solo apaga el resalte si el puntero salió de la columna de verdad (no
    // al pasar de una tarjeta a otra dentro de ella, que también dispara
    // dragleave del contenedor).
    if (e.currentTarget.contains(e.relatedTarget)) return;
    setDragOverStatus((prev) => (prev === status ? null : prev));
  }, []);

  const handleColumnDrop = useCallback((e, status) => {
    e.preventDefault();
    const draggedId = draggedTaskId;
    setDraggedTaskId(null);
    setDragOverStatus(null);
    if (draggedId == null) return;
    const draggedTask = tasks.find((t) => t.id === draggedId);
    // resolveTaskDrop ya filtra el no-op (misma columna) y cualquier estado
    // que no sea una de las 7 columnas del tablero; updateTask con
    // skipAporteRecalc:true deja intacto el aporte histórico (H-0XX, ver
    // doctrina en src/lib/aporte.js) — arrastrar solo cambia el estado, nunca
    // recalcula el jarrón de las super-tareas.
    const next = resolveTaskDrop(draggedTask, status);
    if (next) updateTask(next, { skipAporteRecalc: true });
  }, [draggedTaskId, tasks, updateTask]);

  const ss = { background: "var(--color-background-secondary)", border: "0.5px solid var(--color-border-tertiary)", color: "var(--color-text-secondary)", borderRadius: 6, padding: "6px 8px", fontSize: 12, cursor: "pointer", outline: "none", fontFamily: "inherit" };
  const si = { ...ss, color: "var(--color-text-primary)" };

  return (
    <div>
      <div style={{ background: "#ffffff", borderRadius: 12, boxShadow: "0 2px 12px rgba(84,44,156,0.08)", padding: "12px 16px", marginBottom: 16 }}>
      <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center" }}>
        <button onClick={openNew} style={{ background: "linear-gradient(135deg, #ec6c04, #f07d1e)", border: "none", color: "#fff", borderRadius: 8, padding: "8px 16px", cursor: "pointer", fontSize: 13, fontWeight: 600, boxShadow: "0 3px 10px rgba(236,108,4,0.3)" }}>
          + Nueva tarea
        </button>
        <input style={si} placeholder="Buscar tarea o ID..." value={search} onChange={(e) => setSearch(e.target.value)} />
        <select style={ss} value={fStatus} onChange={(e) => setFStatus(e.target.value)}>
          <option value="">Todos los estados</option>
          {ESTADOS.map((s) => <option key={s}>{s}</option>)}
        </select>
        <select style={ss} value={fType} onChange={(e) => setFType(e.target.value)}>
          <option value="">Todos los tipos</option>
          {(taskTypes.length ? taskTypes.map((t) => t.name) : DEFAULT_TASK_TYPES).map((t) => <option key={t}>{t}</option>)}
        </select>
        <select style={ss} value={fIndicator} onChange={(e) => setFIndicator(e.target.value)}>
          <option value="">Todos los indicadores</option>
          {indicators.map((i) => <option key={i.id}>{i.name}</option>)}
        </select>
        <select style={ss} value={fResponsible} onChange={(e) => setFResponsible(e.target.value)}>
          <option value="">Todos los responsables</option>
          {participants.map((p) => <option key={p.id} value={p.name}>{p.name}</option>)}
        </select>
        <label style={{ fontSize: 12, color: "var(--color-text-secondary)" }}>Desde</label>
        <input type="date" style={si} value={fDateFrom} onChange={(e) => setFDateFrom(e.target.value)} />
        <label style={{ fontSize: 12, color: "var(--color-text-secondary)" }}>Hasta</label>
        <input type="date" style={si} value={fDateTo} onChange={(e) => setFDateTo(e.target.value)} />
        <span style={{ fontSize: 12, color: "var(--color-text-secondary)", marginLeft: "auto" }}>
          {filtered.length} tarea{filtered.length !== 1 ? "s" : ""}
        </span>
      </div>
      </div>

      <div style={{ display: "flex", gap: 14, overflowX: "auto", paddingBottom: 12, minHeight: 200 }}>
        {ESTADOS.map((status) => {
          // Columna resaltada mientras se arrastra una tarjeta por encima.
          const isDropTarget = dragOverStatus === status && draggedTaskId !== null;
          return (
            <div
              key={status}
              onDragOver={(e) => handleColumnDragOver(e, status)}
              onDragLeave={(e) => handleColumnDragLeave(e, status)}
              onDrop={(e) => handleColumnDrop(e, status)}
              style={{
                flexShrink: 0, width: 210, background: "#ffffff", borderRadius: 14,
                boxShadow: isDropTarget ? "0 0 0 2px #542c9c, 0 4px 20px rgba(84,44,156,0.22)" : "0 2px 16px rgba(84,44,156,0.06)",
                padding: "12px 10px", transition: "box-shadow 0.15s ease",
              }}
            >
              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 10, paddingBottom: 8, borderBottom: `2px solid ${STATUS_COLORS[status]}` }}>
                <span style={{ fontSize: 11, fontWeight: 500, color: STATUS_COLORS[status], textTransform: "uppercase", letterSpacing: "0.06em" }}>{status}</span>
                <span style={{ fontSize: 11, background: STATUS_LIGHT[status], color: STATUS_COLORS[status], borderRadius: 10, padding: "1px 7px", fontWeight: 500 }}>
                  {grouped[status]?.length || 0}
                </span>
              </div>
              {(grouped[status] || []).map((task) => (
                // Envoltorio plano (no memoizado) que carga el arrastre: deja a
                // TaskCardWithClick/TaskCard —memoizados— sin props nuevas, así
                // que arrastrar por el tablero no repinta el resto de tarjetas.
                // Límite conocido y aceptado: `draggable` es un API de mouse del
                // navegador y no responde al dedo en móvil ni al teclado; ahí (y
                // como camino accesible) se sigue abriendo la tarjeta con clic y
                // cambiando el Estado desde el formulario.
                <div
                  key={task.id}
                  draggable
                  onDragStart={(e) => handleCardDragStart(e, task.id)}
                  onDragEnd={handleCardDragEnd}
                  style={{ opacity: draggedTaskId === task.id ? 0.5 : 1 }}
                >
                  <TaskCardWithClick task={task} openEdit={openEdit} customFieldDefs={shownTaskFieldDefs} krTitle={resolveKrTitle(task.krId, krTitleById)} />
                </div>
              ))}
            </div>
          );
        })}
      </div>

      {modal && form && (
        <Modal
          title={modal === "new" ? `Nueva tarea${form.id != null ? ` #${form.id}` : ""}` : `Tarea #${form.id} — ${form.title || "Sin título"}`}
          onClose={closeAttempt}
          onSave={save}
          onDiscard={discard}
          onDelete={modal !== "new" ? del : undefined}
          saving={saving}
          saveLabel={saving ? "Guardando…" : "Guardar"}
        >
          <TaskForm task={form} setTask={setForm} participants={participants} indicators={indicators} taskTypes={taskTypes} currentUser={currentUser} weights={weights} dimensions={dimensions} keyResults={keyResults} sprints={sprints} taskHistory={taskHistory} tasks={tasks} customFieldDefs={taskFieldDefs} projectId={projectId} onPendingSuperLinksChange={handlePendingSuperLinksChange} />
        </Modal>
      )}
    </div>
  );
}
