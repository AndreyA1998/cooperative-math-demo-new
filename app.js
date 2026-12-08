import { request } from "./transport.js";
import { readViewState, saveViewState, claimInitialSelection, isViewStateResetting } from "./view-state.js";

const byId = (id) => document.getElementById("atomic-" + id);
const catalogueControls = byId("catalogue-controls");
const idSelect = byId("problem-id");
const subjectSelect = byId("subject");
const splitSelect = byId("split");
const seedInput = byId("seed");
const seedMode = byId("seed-mode");
const subjectNames = { algebra: "Алгебра", counting_and_probability: "Комбинаторика и вероятность", geometry: "Геометрия", intermediate_algebra: "Продвинутая алгебра", number_theory: "Теория чисел", prealgebra: "Начальная алгебра", precalculus: "Предварительный курс анализа" };
const SLOT = /⟨([^⟨⟩]*)⟩/g;
const DECIMAL_SEED = /^[0-9]{1,20}$/;
const taskNumber = (id) => id.slice(id.lastIndexOf("/") + 1);
const groups = new Map();
const tasks = new Map();
let catalogue = [];
let activeGroup;
let activeId;
let initialising = false;
let revision = 0;
let restoring = false;
let activated = false;
let ready = false;
function selectInitialTask() {
  if (ready && activated && !activeId && claimInitialSelection("atomic")) void selectRandomTask();
}
window.addEventListener("math-view-change", (event) => {
  if (event.detail !== "atomic") return;
  activated = true;
  selectInitialTask();
});
function persistTask() {
  const state = tasks.get(activeId);
  if (!state || restoring) return;
  void saveViewState("atomic", { id: activeId, seedMode: state.seedMode ?? false,
    seed: state.seed ?? "", variantSeed: state.variant?.seed ?? null });
}

async function getJSON(action, fields) {
  return (await request("GET", "/api/" + action, new URLSearchParams(fields).toString())).data;
}
function showStatus(message, error = false) {
  byId("status").textContent = message;
  byId("status").classList.toggle("error", error);
  byId("status").hidden = !message;
}
function setSeedMode(checked) {
  seedMode.checked = checked;
  byId("seed-setting").hidden = !checked;
  seedInput.disabled = !checked;
}
function remember() {
  const state = tasks.get(activeId);
  if (state) Object.assign(state, { seed: seedInput.value, seedMode: seedMode.checked });
  if (activeGroup && activeId) groups.set(activeGroup, activeId);
  persistTask();
}
function filterCatalogue(preferredId) {
  activeGroup = subjectSelect.value + "/" + splitSelect.value;
  const matches = catalogue.filter((entry) => entry.subject === subjectSelect.value && entry.split === splitSelect.value)
    .sort((a, b) => Number(taskNumber(a.id)) - Number(taskNumber(b.id)));
  idSelect.replaceChildren(...matches.map(({ id }) => new Option(taskNumber(id), id)));
  const remembered = preferredId ?? groups.get(activeGroup);
  if (matches.some(({ id }) => id === remembered)) idSelect.value = remembered;
  byId("catalogue-count").textContent = matches.length ? `${new Intl.NumberFormat("ru").format(matches.length)} задач в разделе` : "В этом разделе нет задач.";
  byId("generate").disabled = !matches.length;
  byId("generate-random").disabled = !matches.length;
}
function updateURL(state) {
  const url = new URL(window.location.href);
  url.search = new URLSearchParams(state.variant ? { id: activeId, seed: state.variant.seed } : { id: activeId });
  window.history.replaceState(null, "", url);
}
// The statement as parts: plain text with the parameters of the task in blue — the symbolic
// expression in a template, the value where it stands in the text of a filled task.
function statementSegments(text, marks, filled) {
  const parts = [];
  let at = 0;
  for (const mark of marks) {
    if (mark.start > at) parts.push({ kind: "text", text: text.slice(at, mark.start) });
    parts.push({ kind: "parameter", key: mark.name, role: "external",
      text: filled ? text.slice(mark.start, mark.end) : mark.name, filled });
    at = mark.end;
  }
  if (at < text.length) parts.push({ kind: "text", text: text.slice(at) });
  return parts;
}
function templateSegments(statement) {
  return statementSegments(statement,
    [...statement.matchAll(SLOT)].map((match) => ({ start: match.index, end: match.index + match[0].length, name: match[1] })), false);
}
function variantSegments(variant) {
  return statementSegments(variant.problem, variant.spans ?? [], true);
}
function slotSpan(part) {
  const span = document.createElement("span");
  span.className = "parameter-slot slot-" + part.role + (part.filled ? " slot-filled" : "");
  span.dataset.parameter = part.key;
  span.textContent = part.text;
  return span;
}
function renderStatement(target, parts) {
  target.replaceChildren(...parts.map((part) => part.kind === "parameter" ? slotSpan(part) : document.createTextNode(part.text)));
}
function renderTask(state) {
  if (isViewStateResetting()) return;
  const token = ++revision;
  byId("problem-card").hidden = false;
  const variant = state.variant;
  const text = byId("problem-text");
  byId("placeholder").hidden = true;
  text.hidden = false;
  byId("mode").textContent = variant ? "Задача" : "Шаблон";
  byId("problem-title").textContent = "Задача";
  byId("answer-value").textContent = variant?.answer ?? "—";
  byId("reset").disabled = !variant;
  byId("download").hidden = false;
  byId("download").textContent = variant ? "Скачать задачу" : "Скачать шаблон";
  byId("copy-status").textContent = "";
  byId("copy").disabled = false;
  const source = variant?.parameters ?? Object.fromEntries(state.template.inputs.map((input) => [input.name, null]));
  const chips = state.template.inputs.map((input) => {
    const chip = document.createElement("span");
    chip.className = "input-chip";
    const label = document.createElement("span");
    label.className = "input-name";
    label.textContent = source[input.name] == null ? "" : input.name + " = ";
    const value = document.createElement("span");
    value.className = "parameter-slot slot-external" + (source[input.name] != null ? " slot-filled" : "");
    value.dataset.parameter = input.name;
    value.textContent = source[input.name] ?? input.name;
    chip.append(label, value);
    return chip;
  });
  byId("params").replaceChildren(...chips);
  byId("params").hidden = !chips.length;
  setSeedMode(state.seedMode ?? false);
  seedInput.value = state.seed ?? "";
  renderStatement(text, variant
    ? variantSegments(variant)
    : templateSegments(state.template.statement || state.template.problem_template));
  updateURL(state);
  persistTask();
}
async function selectTask() {
  if (isViewStateResetting()) return;
  remember();
  activeId = idSelect.value;
  if (!activeId) return;
  idSelect.querySelector('option[value=""]')?.remove();
  byId("problem-card").hidden = false;
  byId("generate").disabled = false;
  groups.set(activeGroup, activeId);
  let state = tasks.get(activeId);
  if (state) { renderTask(state); showStatus(""); return; }
  const id = activeId;
  const token = ++revision;
  byId("problem-text").hidden = true;
  byId("params").hidden = true;
  byId("placeholder").hidden = false;
  byId("placeholder").textContent = "Загружаем шаблон…";
  byId("problem-title").textContent = "Задача";
  byId("mode").textContent = "Шаблон";
  byId("answer-value").textContent = "—";
  byId("reset").disabled = true;
  byId("copy").disabled = true;
  byId("download").hidden = true;
  catalogueControls.disabled = true;
  showStatus("Загружаем шаблон…");
  try {
    const template = await getJSON("template", { id });
    if (isViewStateResetting()) return;
    state = { template, variant: null, seed: "", seedMode: false };
    tasks.set(id, state);
    if (id === activeId && revision === token) { renderTask(state); showStatus(""); }
  } catch (error) {
    if (id === activeId && !isViewStateResetting()) {
      byId("placeholder").textContent = "Нажмите «Заполнить числа», чтобы повторить загрузку шаблона.";
      showStatus(error.message || "Не удалось загрузить шаблон.", true);
    }
  } finally { catalogueControls.disabled = false; }
}
async function changeFilter() {
  remember();
  // Clear the old identity before selecting within the next subject/split group.
  activeId = undefined;
  filterCatalogue();
  await selectTask();
}
async function generateVariant(seed) {
  if (!activeId || catalogueControls.disabled || isViewStateResetting()) return;
  if (!tasks.has(activeId)) {
    await selectTask();
    if (!tasks.has(activeId)) return;
    const recovered = tasks.get(activeId);
    recovered.seedMode = seed !== undefined;
    if (seed !== undefined) recovered.seed = seed;
    setSeedMode(recovered.seedMode);
    seedInput.value = recovered.seed;
  }
  remember();
  const id = activeId;
  const fields = seed === undefined ? { id } : { id, seed };
  catalogueControls.disabled = true;
  showStatus("Вычисляем…");
  try {
    const variant = await getJSON("generate", fields);
    if (isViewStateResetting()) return;
    const state = tasks.get(id);
    state.variant = variant;
    state.seed = variant.seed;
    if (activeId === id) renderTask(state);
    showStatus("");
  } catch (error) { if (!isViewStateResetting()) showStatus(error.message || "Не удалось заполнить числа.", true); }
  finally { catalogueControls.disabled = false; }
}
async function init() {
  if (initialising || catalogue.length) return;
  initialising = true;
  try {
    catalogue = (await getJSON("catalogue")).problems;
    const subjects = [...new Set(catalogue.map(({ subject }) => subject))];
    subjectSelect.replaceChildren(...subjects.map((subject) => new Option(subjectNames[subject] ?? subject, subject)));
    subjectSelect.value = subjects.includes("algebra") ? "algebra" : subjects[0];
    splitSelect.value = "test";
    filterCatalogue();
    catalogueControls.disabled = false;
    setSeedMode(false);
    seedInput.value = "";
    const empty = new Option("Выберите", "", true, true);
    empty.disabled = true;
    idSelect.prepend(empty);
    idSelect.value = "";
    byId("generate").disabled = true;
    byId("copy").disabled = true;
    byId("problem-card").hidden = true;
    // Only a saved user selection restores on reload; query parameters do not generate a task.
    const url = new URL(window.location.href);
    url.searchParams.delete("id");
    url.searchParams.delete("seed");
    window.history.replaceState(null, "", url);
    showStatus("");
    const saved = await readViewState("atomic");
    if (isViewStateResetting()) return;
    const entry = saved && catalogue.find(item => item.id === saved.id);
    if (entry) {
      restoring = true;
      try {
        subjectSelect.value = entry.subject; splitSelect.value = entry.split;
        filterCatalogue(entry.id); await selectTask();
        if (isViewStateResetting()) return;
        const state = tasks.get(activeId);
        if (state) {
          state.seedMode = saved.seedMode === true; state.seed = String(saved.seed ?? "");
          setSeedMode(state.seedMode); seedInput.value = state.seed;
          if (saved.variantSeed != null && DECIMAL_SEED.test(saved.variantSeed)) await generateVariant(String(saved.variantSeed));
          // The seed input may contain an unsubmitted draft for the next task.
          state.seed = String(saved.seed ?? ""); state.seedMode = saved.seedMode === true;
          renderTask(state);
        }
      } finally { restoring = false; }
    }
    ready = true;
    selectInitialTask();
  } catch { if (!isViewStateResetting()) showStatus("Не удалось загрузить каталог. Повторите загрузку выше.", true); }
  finally { initialising = false; }
}
seedInput.addEventListener("input", remember);
seedMode.addEventListener("change", () => { setSeedMode(seedMode.checked); remember(); });
subjectSelect.addEventListener("change", () => { void changeFilter(); });
splitSelect.addEventListener("change", () => { void changeFilter(); });
idSelect.addEventListener("change", () => { void selectTask(); });
byId("generator").addEventListener("submit", (event) => { event.preventDefault(); void generateVariant(seedMode.checked ? seedInput.value : undefined); });
async function selectRandomTask() {
  if (isViewStateResetting()) return;
  remember();
  idSelect.querySelector('option[value=""]')?.remove();
  idSelect.selectedIndex = Math.floor(Math.random() * idSelect.options.length);
  await selectTask();
  const state = tasks.get(activeId);
  if (!state) return;
  state.variant = null;
  state.seedMode = false;
  renderTask(state);
}
byId("generate-random").addEventListener("click", () => { void selectRandomTask(); });
byId("reset").addEventListener("click", () => {
  remember();
  const state = tasks.get(activeId);
  if (!state) return;
  state.variant = null;
  renderTask(state);
});
function currentTaskText() {
  const state = tasks.get(activeId);
  if (!state) return null;
  if (state.variant) return state.variant.problem;
  return state.template.problem_template || state.template.statement || null;
}
byId("download").addEventListener("click", () => {
  const text = currentTaskText();
  if (text == null) return;
  const variant = tasks.get(activeId).variant;
  const url = URL.createObjectURL(new Blob([text], { type: "text/plain;charset=utf-8" }));
  const link = document.createElement("a");
  link.href = url;
  link.download = variant ? "math-task-" + variant.seed + ".txt" : "math-template-" + taskNumber(activeId) + ".txt";
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
});
byId("copy").addEventListener("click", async () => {
  const text = currentTaskText();
  if (text == null) return;
  try { await navigator.clipboard.writeText(text); byId("copy-status").textContent = "Скопировано"; }
  catch { byId("copy-status").textContent = "Не удалось скопировать. Выделите условие вручную."; }
});
window.addEventListener("math-runtime-ready", () => { void init(); });
void init();
