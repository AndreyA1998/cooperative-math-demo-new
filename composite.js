import { request } from "./transport.js";
import { readViewState, saveViewState, claimInitialSelection, isViewStateResetting } from "./view-state.js";

const byId = (id) => document.getElementById("composite-" + id);
const tree = byId("tree");
const structureControls = byId("structure-controls");
const parameterControls = byId("parameter-controls");
const formatNumber = new Intl.NumberFormat("ru");
const pluralRules = new Intl.PluralRules("ru");
function quantity(value, one, few, many) {
  return formatNumber.format(value) + " " + ({ one, few, many }[pluralRules.select(value)] ?? many);
}
const subjectNames = { algebra: "Алгебра", counting_and_probability: "Комбинаторика и вероятность", geometry: "Геометрия", intermediate_algebra: "Продвинутая алгебра", number_theory: "Теория чисел", prealgebra: "Начальная алгебра", precalculus: "Предварительный курс анализа" };
function origin(taskId) {
  const [subject, split, number] = taskId.split("/");
  return { subject: subjectNames[subject] ?? subject, detail: "№ " + number + " · " + split };
}
const SLOT = /⟨([^⟨⟩]*)⟩/g;          // a slot of a statement: the value of an input, or of an expression in the inputs
const DECIMAL_SEED = /^[0-9]{1,20}$/;
const CONTROL_IDS = ["depth", "width", "split", "reuse", "structure-seed", "parameter-seed", "structure-seed-mode", "parameter-seed-mode"];

// A tree is a pure function of a request: the sizes, the split, and two seeds. The template
// is drawn by the seed of the template and carries no number; a variant fills the same
// template by the seed of the parameters.
let asked;                // the request that drew the template
let template;
let variant;
let presentationRevision = 0;
let pendingTreeCenter = false;
let restoring = false;
let activated = false;
let restoreComplete = false;
let hasSavedTree = false;
function selectInitialTree() {
  if (restoreComplete && activated && !hasSavedTree && !asked && claimInitialSelection("composite")) buildTree();
}
function persistTree() {
  if (!asked || restoring) return;
  const controls = {};
  for (const id of ["depth", "width", "split", "structure-seed", "parameter-seed"]) controls[id] = byId(id).value;
  for (const id of ["reuse", "structure-seed-mode", "parameter-seed-mode"]) controls[id] = byId(id).checked;
  void saveViewState("composite", { request: asked, paramSeed: variant?.param_seed ?? null, controls });
}
function showStatus(message, error = false) {
  byId("status").textContent = message;
  byId("status").classList.toggle("error", error);
  byId("status").hidden = !message;
}
async function postJSON(action, body) { return request("POST", "/api/composite/" + action, "", body); }
function element(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}
function svgElement(tag, attributes = {}, text = "") {
  const node = document.createElementNS("http://www.w3.org/2000/svg", tag);
  for (const [key, value] of Object.entries(attributes)) node.setAttribute(key, value);
  node.textContent = text;
  return node;
}
const nodeWidth = 200;
const nodeHeight = 104;
const columnGap = 24;
const rowHeight = 190;
const inset = 28;
function layoutTree(scheme, flowByNode) {
  const nodes = new Map(scheme.nodes.map((node) => [node.id, node]));
  const positions = new Map();
  const gaps = [];
  function measure(id, row) {
    gaps[row] = Math.max(gaps[row] ?? rowHeight - nodeHeight,
      ...flowByNode.get(id).map((flow) => flow.targetHeight + flow.formulaHeight + 52));
    nodes.get(id).children.forEach((child) => measure(child, row + 1));
  }
  measure(scheme.nodes[0].id, 0);
  const offsets = [inset];
  gaps.forEach((gap, row) => { offsets[row + 1] = offsets[row] + nodeHeight + gap; });
  let column = 0, lastRow = 0;
  function place(id, row) {
    const children = nodes.get(id).children.map((child) => place(child, row + 1));
    const x = children.length ? (children[0] + children.at(-1)) / 2 : column++;
    positions.set(id, { x: inset + nodeWidth / 2 + x * (nodeWidth + columnGap), y: offsets[row] });
    lastRow = Math.max(lastRow, row);
    return x;
  }
  place(scheme.nodes[0].id, 0);
  return { nodes, positions, width: inset * 2 + column * (nodeWidth + columnGap) - columnGap, height: offsets[lastRow] + nodeHeight + inset };
}
const inputMeasure = document.createElement("canvas").getContext("2d");
inputMeasure.font = "12px system-ui";
function wrapInput(value) {
  const lines = [];
  let line = "";
  for (const character of value) {
    if (line && inputMeasure.measureText(line + character).width > nodeWidth - 24) {
      lines.push(line);
      line = "";
    }
    line += character;
  }
  if (line) lines.push(line);
  return lines;
}
// An exact answer can run to thousands of digits. The picture shows the start of a long value;
// the whole of it stays in the cards below and in the text that is copied.
const shorten = (text) => text.length > 96 ? text.slice(0, 90) + "…" : text;
function flowRows(scheme) {
  // By node id: for every child, the ports of this node it feeds. A port shows the formula of its
  // edge above the child, and under the parent the value the adapter carried into the parent.
  return new Map(scheme.nodes.map((node) => {
    const ports = node.inputs.map((name, index) => {
      const edge = scheme.edges.find((item) => item.parent === node.id && item.port === index);
      const value = edge?.value ?? null;
      return { source: edge?.child, index, name, value,
        formula: edge?.formula ?? name,
        targetLines: value == null ? [] : wrapInput(shorten(name + " = " + value)),
        formulaLines: wrapInput(edge?.formula ?? name) };
    });
    const flows = node.children.map((child) => {
      const rows = ports.filter((port) => port.source === child);
      const height = (key) => rows.reduce((sum, port) => sum + port[key].length * 16 + 18, 0) - (rows.length ? 6 : 0);
      return { child, rows, targetHeight: height("targetLines"), formulaHeight: height("formulaLines") };
    });
    return [node.id, flows];
  }));
}
function flowLabel(port, target, x, y, kind) {
  const final = kind === "target";
  const lines = final ? port.targetLines : port.formulaLines;
  const height = lines.length * 16 + 12;
  const group = svgElement("g", { class: final ? "tree-edge-target" : "tree-edge-formula",
    "data-source": port.source, "data-target": target, "data-input-index": port.index,
    "data-parameter": port.name, "data-value": final ? port.value ?? "" : "",
    transform: `translate(${x - nodeWidth / 2} ${y})` });
  group.append(svgElement("rect", { width: nodeWidth, height, rx: final ? 3 : 14,
    class: final ? "tree-target-box" : "tree-edge-label" }));
  const text = svgElement("text", { class: final ? "tree-target-label" : "tree-input" });
  lines.forEach((line, index) => text.append(svgElement("tspan", { x: 12, y: 20 + index * 16 }, line)));
  group.append(text);
  return group;
}
function renderTree(scheme, filled = null) {
  const flowByNode = flowRows(scheme);
  const { positions, width, height } = layoutTree(scheme, flowByNode);
  const root = scheme.nodes[0].id;
  // Under every leaf, its own inputs: their names, and the exact values once the tree is filled.
  const external = scheme.nodes.filter((node) => !node.children.length).map((node) => {
    let offset = 0;
    const rows = node.inputs.map((name) => {
      const value = filled ? node.parameters?.[name] ?? null : null;
      const lines = wrapInput(value == null ? name : shorten(name + " = " + value));
      const row = { name, value, lines, offset, height: Math.max(1, lines.length) * 16 + 12 };
      offset += row.height + 6;
      return row;
    });
    return { node, rows, height: Math.max(0, offset - 6) };
  });
  const inputY = height + 8;
  const fullHeight = inputY + Math.max(0, ...external.map((panel) => panel.height)) + inset;
  tree.setAttribute("viewBox", `0 0 ${width} ${fullHeight}`);
  tree.setAttribute("width", width);
  tree.setAttribute("height", fullHeight);
  const defs = svgElement("defs");
  const marker = svgElement("marker", { id: "composite-tree-arrow", viewBox: "0 0 8 8", refX: 7, refY: 4, markerWidth: 5, markerHeight: 5, orient: "auto" });
  marker.append(svgElement("path", { d: "M0 0 L8 4 L0 8 Z", class: "tree-arrow" }));
  defs.append(marker);
  const inputMarker = svgElement("marker", { id: "composite-input-arrow", viewBox: "0 0 8 8", refX: 7, refY: 4, markerWidth: 5, markerHeight: 5, orient: "auto" });
  inputMarker.append(svgElement("path", { d: "M0 0 L8 4 L0 8 Z", class: "tree-external-arrow" }));
  defs.append(inputMarker);
  const externalEdges = svgElement("g");
  const externalPanels = svgElement("g");
  for (const { node, rows } of external) {
    const at = positions.get(node.id);
    externalEdges.append(svgElement("path", { class: "tree-external-edge", "data-leaf": node.id, d: `M ${at.x} ${inputY} L ${at.x} ${at.y + nodeHeight + 2}`, "marker-end": "url(#composite-input-arrow)" }));
    const panel = svgElement("g", { class: "tree-external-inputs", "data-leaf": node.id, transform: `translate(${at.x - nodeWidth / 2} ${inputY})` });
    for (const { name, value, lines, offset, height: rowHeight } of rows) {
      const row = svgElement("g", { class: "tree-external-input" + (value != null ? " tree-external-filled" : ""), "data-parameter": name, "data-value": value ?? "", transform: `translate(0 ${offset})` });
      row.append(svgElement("rect", { class: "tree-external-chip", width: nodeWidth, height: rowHeight, rx: 7 }));
      const text = svgElement("text", { class: "tree-external-label" });
      lines.forEach((line, index) => text.append(svgElement("tspan", { x: 12, y: 20 + index * 16 }, line)));
      row.append(text);
      panel.append(row);
    }
    externalPanels.append(panel);
  }
  const edges = svgElement("g");
  const labels = svgElement("g");
  const cards = svgElement("g");
  for (const node of scheme.nodes) {
    const at = positions.get(node.id);
    for (const flow of flowByNode.get(node.id)) {
      const child = positions.get(flow.child);
      const targetY = at.y + nodeHeight + 18;
      const bend = at.y + nodeHeight + 8;
      edges.append(svgElement("path", { class: "tree-edge", d: `M ${child.x} ${child.y} L ${child.x} ${targetY} C ${child.x} ${bend} ${at.x} ${bend} ${at.x} ${at.y + nodeHeight + 2}`, "marker-end": "url(#composite-tree-arrow)" }));
      let targetOffset = targetY;
      let formulaOffset = child.y - 18 - flow.formulaHeight;
      for (const port of flow.rows) {
        if (port.targetLines.length) labels.append(flowLabel(port, node.id, child.x, targetOffset, "target"));
        labels.append(flowLabel(port, node.id, child.x, formulaOffset, "formula"));
        targetOffset += port.targetLines.length * 16 + 18;
        formulaOffset += port.formulaLines.length * 16 + 18;
      }
    }
    const source = origin(node.task_id);
    const answer = filled ? node.answer ?? null : null;
    const shown = answer != null && answer.length > 24 ? answer.slice(0, 12) + "…" : answer;
    const card = svgElement("g", { transform: `translate(${at.x - nodeWidth / 2} ${at.y})`, class: "tree-task", "data-node": node.id, tabindex: 0, role: "button", "aria-label": "Задача " + node.number + ", " + source.subject + ", " + source.detail + (answer != null ? ", ответ " + answer : "") });
    card.append(svgElement("rect", { width: nodeWidth, height: nodeHeight, rx: 13, class: "tree-node" + (node.id === root ? " tree-root" : "") }));
    card.append(svgElement("text", { x: 16, y: 22, class: "tree-label" }, String(node.number)));
    card.append(svgElement("text", { x: 16, y: 41, class: "tree-origin" }, source.subject));
    card.append(svgElement("text", { x: 16, y: 57, class: "tree-origin" }, source.detail));
    card.append(svgElement("text", { x: 16, y: 85, class: answer != null ? "tree-node-answer" : "tree-empty-answer", ...(String(shown ?? "").length > 18 ? { textLength: nodeWidth - 32, lengthAdjust: "spacingAndGlyphs" } : {}) }, shown ?? "—"));
    const activate = () => document.querySelector(`[data-card-node="${node.id}"]`)?.scrollIntoView({ behavior: "smooth", block: "center" });
    card.addEventListener("click", activate);
    card.addEventListener("keydown", (event) => { if (event.key === "Enter" || event.key === " ") { event.preventDefault(); activate(); } });
    cards.append(card);
  }
  tree.replaceChildren(svgElement("title", { id: "composite-svg-title" }, "Дерево задач"), svgElement("desc", { id: "composite-svg-description" }, "Ответы передаются снизу вверх. Номера соответствуют карточкам под деревом."), defs, edges, externalEdges, labels, cards, externalPanels);
}
function slotSpan(part) {
  const span = element("span", "parameter-slot slot-" + part.role + (part.filled ? " slot-filled" : ""), part.text);
  span.dataset.parameter = part.key;
  return span;
}
// The statement as parts: plain text and the parameters in it — blue for the parameters of a leaf,
// amber for the inputs an internal node receives from its children. In a template a slot shows its
// symbolic expression; in a filled tree an internal node shows the value of its slots, and a leaf —
// its values where they stand in the text.
function statementParts(node) {
  const statement = node.statement;
  const role = node.children.length ? "internal" : "external";
  const marks = node.spans?.length
    ? node.spans.map((span) => ({ start: span.start, end: span.end, name: span.expression, value: span.value }))
    : [...statement.matchAll(SLOT)].map((match, index) =>
      ({ start: match.index, end: match.index + match[0].length, name: match[1], value: node.slots?.[index]?.value }));
  const parts = [];
  let at = 0;
  for (const mark of marks) {
    if (mark.start > at) parts.push({ kind: "text", text: statement.slice(at, mark.start) });
    parts.push({ kind: "parameter", key: mark.name, role, text: mark.value ?? mark.name, filled: mark.value != null });
    at = mark.end;
  }
  if (at < statement.length) parts.push({ kind: "text", text: statement.slice(at) });
  return parts;
}
function renderStatement(target, node) {
  target.replaceChildren(...statementParts(node).map((part) => part.kind === "parameter" ? slotSpan(part) : document.createTextNode(part.text)));
}
function renderCards(scheme, filled) {
  const token = ++presentationRevision;
  const numbers = new Map(scheme.nodes.map((node) => [node.id, node.number]));
  const cards = [...scheme.nodes].sort((left, right) => left.number - right.number).map((node) => {
    const card = element("article", "subproblem-card");
    card.dataset.node = node.id;
    card.dataset.cardNode = node.id;
    const header = element("header", "subproblem-heading");
    header.append(element("span", "task-number", String(node.number)));
    header.append(element("h3", "", "Задача " + node.number));
    const source = origin(node.task_id);
    header.append(element("span", "subproblem-origin", source.subject + " · " + source.detail));
    const answer = element("div", "subproblem-answer");
    answer.append(element("span", "", "Ответ"), element("strong", "", filled ? node.answer ?? "—" : "—"));
    header.append(answer);
    card.append(header);
    if (node.children.length) {
      // Every input of the task comes from a child, through the formula of the edge between them.
      const flow = element("div", "subproblem-flow");
      node.inputs.forEach((name, index) => {
        const edge = scheme.edges.find((item) => item.parent === node.id && item.port === index);
        const child = scheme.nodes.find((item) => item.id === edge.child);
        const line = element("span", "flow-item");
        line.dataset.source = edge.child;
        line.dataset.inputIndex = index;
        line.append(element("span", "flow-source", "Ans(" + numbers.get(edge.child) + ")"));
        if (filled) line.append(element("span", "flow-answer", "= " + shorten(child.answer)));
        line.append(element("span", "flow-arrow", "→"));
        line.append(element("span", "flow-target", edge.formula));
        if (filled) {
          const value = element("span", "parameter-slot slot-internal slot-filled", name + " = " + shorten(edge.value));
          value.dataset.parameter = name;
          line.append(element("span", "flow-arrow", "→"), value);
        }
        flow.append(line);
      });
      card.append(flow);
    } else {
      const inputs = element("div", "subproblem-inputs");
      for (const name of node.inputs) {
        const chip = element("span", "input-chip");
        const value = filled ? node.parameters?.[name] ?? null : null;
        const slot = element("span", "parameter-slot slot-external" + (value != null ? " slot-filled" : ""), value ?? name);
        slot.dataset.parameter = name;
        chip.append(element("span", "input-name", value == null ? "" : name + " = "), slot);
        inputs.append(chip);
      }
      card.append(inputs);
    }
    const statement = element("div", "subproblem-statement");
    renderStatement(statement, node);
    card.append(statement);
    return card;
  });
  byId("public-template").replaceChildren(...cards);
  byId("public-template").classList.add("formatted-presentation");
}
function showTree(scheme, filled) {
  if (isViewStateResetting()) return;
  template = scheme;
  variant = filled;
  // A variant is the same scheme with the numbers: everything is drawn from it when there is one.
  const data = filled ?? scheme;
  presentationRevision++;
  byId("mode").textContent = filled ? "Задача" : "Шаблон";
  byId("instance-result").hidden = !filled;
  byId("root-answer").textContent = filled ? filled.answer : "—";
  byId("reset-parameters").disabled = !filled;
  byId("download").hidden = false;
  byId("download").textContent = filled ? "Скачать задачу" : "Скачать шаблон";
  byId("current-copy-status").textContent = "";
  byId("schema-results").hidden = false;
  byId("parameter-hint").hidden = true;
  byId("schema-meta").textContent = [quantity(data.nodes.length, "задача", "задачи", "задач"),
    quantity(data.size.depth, "уровень", "уровня", "уровней"),
    quantity(data.size.width, "лист", "листа", "листьев")].join(" · ");
  const reduced = data.size.width < data.requested.width || data.size.depth < data.requested.depth;
  byId("width-notice").textContent = reduced
    ? `Запрошен размер ${formatNumber.format(data.requested.width)} × ${formatNumber.format(data.requested.depth)}, доступно ${formatNumber.format(data.size.width)} × ${formatNumber.format(data.size.depth)}: дерева такого размера из разных задач построить нельзя.`
    : "";
  byId("width-notice").hidden = !reduced;
  byId("reuse-notice").hidden = !data.warnings.some((line) => line.startsWith("reuse enabled"));
  renderTree(data, filled);
  renderCards(data, filled);
  // A hidden page has no geometry; center its new tree once it is laid out.
  pendingTreeCenter = true;
  centerPendingTree();
  persistTree();
}
function centerPendingTree() {
  const viewport = byId("tree-viewport");
  if (!pendingTreeCenter || !viewport.clientWidth) return;
  const root = tree.querySelector(".tree-root").getBoundingClientRect();
  const frame = viewport.getBoundingClientRect();
  // An asymmetric tree's root need not lie at the center of the full canvas.
  viewport.scrollLeft += root.left + root.width / 2
    - frame.left - viewport.clientLeft - viewport.clientWidth / 2;
  viewport.scrollTop = 0;
  pendingTreeCenter = false;
}
window.addEventListener("math-view-change", (event) => {
  if (event.detail !== "composite") return;
  activated = true;
  centerPendingTree();
  selectInitialTree();
});
async function submit(action, body, success, message) {
  if (isViewStateResetting()) return;
  structureControls.disabled = true;
  parameterControls.disabled = true;
  showStatus(message);
  try {
    const result = await postJSON(action, body);
    if (isViewStateResetting()) return;
    await success(result.data);
    if (!isViewStateResetting()) showStatus("");
  } catch (error) { if (!isViewStateResetting()) showStatus(error.message || "Не удалось выполнить вычисление.", true); }
  finally { structureControls.disabled = false; parameterControls.disabled = !asked; }
}
function seedControls(prefix) {
  const mode = byId(prefix + "-seed-mode");
  const input = byId(prefix + "-seed");
  mode.addEventListener("change", () => { byId(prefix + "-seed-setting").hidden = !mode.checked; input.disabled = !mode.checked; });
  return { mode, input };
}
const structureSeed = seedControls("structure");
const parameterSeed = seedControls("parameter");
function seedForSubmission({ mode, input }) {
  if (mode.checked) return input.value;
  const random = new BigUint64Array(1);
  let seed;
  do { seed = crypto.getRandomValues(random)[0].toString(); } while (seed === input.value);
  input.value = seed;
  return seed;
}
function buildTree() {
  const body = { depth: byId("depth").valueAsNumber, width: byId("width").valueAsNumber, split: byId("split").value,
    seed: seedForSubmission(structureSeed), reuse: byId("reuse").checked };
  const text = JSON.stringify(body);
  void submit("build", text, (scheme) => { asked = body; showTree(scheme, null); }, "Подбираем схему…");
}
byId("structure-form").addEventListener("submit", (event) => { event.preventDefault(); buildTree(); });
byId("parameter-form").addEventListener("submit", (event) => {
  event.preventDefault();
  if (!asked) return;
  // The template on the page is the one that was asked for; a seed typed since does not replace it.
  void submit("variant", JSON.stringify({ ...asked, param_seed: seedForSubmission(parameterSeed) }),
    (filled) => showTree(template, filled), "Вычисляем…");
});
byId("reset-parameters").addEventListener("click", () => { if (template) showTree(template, null); });
async function copyText(button, text) {
  let copied = false;
  try {
    if (navigator.clipboard?.writeText) { await navigator.clipboard.writeText(text); copied = true; }
    else {
      const buffer = element("textarea", "copy-buffer");
      buffer.value = text;
      document.body.append(buffer);
      buffer.select();
      copied = document.execCommand("copy");
      buffer.remove();
      button.focus({ preventScroll: true });
    }
  } catch { copied = false; }
  button.parentElement.querySelector("output").textContent = copied ? "Скопировано" : "Выделите текст и скопируйте вручную.";
}
function currentTreeText() {
  return variant?.text ?? template?.text ?? null;
}
byId("copy-current").addEventListener("click", (event) => {
  const text = currentTreeText();
  if (text != null) void copyText(event.currentTarget, text);
});
byId("download").addEventListener("click", () => {
  const text = currentTreeText();
  if (text == null) return;
  const url = URL.createObjectURL(new Blob([text], { type: "text/plain;charset=utf-8" }));
  const link = document.createElement("a");
  link.href = url;
  link.download = variant
    ? "math-task-" + asked.seed + "-" + variant.param_seed + ".txt"
    : "math-template-" + asked.seed + ".txt";
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
});
for (const id of CONTROL_IDS) {
  byId(id).addEventListener("change", persistTree);
  if (["text", "number"].includes(byId(id).type)) byId(id).addEventListener("input", persistTree);
}
function storedTree(saved) {
  // Only a request of this page restores a tree; nothing else that may be stored under the key does.
  const { request, paramSeed } = saved ?? {};
  const seed = (value) => typeof value === "string" && DECIMAL_SEED.test(value) && BigInt(value) < 2n ** 64n;
  if (!request || !["train", "test"].includes(request.split) || typeof request.reuse !== "boolean"
      || !Number.isInteger(request.width) || request.width < 1 || request.width > 128
      || !Number.isInteger(request.depth) || request.depth < 2 || request.depth > 12 || !seed(request.seed)
      || !(paramSeed == null || seed(paramSeed))) return null;
  return { request, paramSeed: paramSeed ?? null };
}
async function restoreTree() {
  structureControls.disabled = true;
  let saved;
  try { saved = await readViewState("composite"); } catch { saved = null; }
  if (isViewStateResetting()) return;
  const stored = storedTree(saved);
  hasSavedTree = stored !== null;
  if (!stored) {
    restoreComplete = true;
    structureControls.disabled = false;
    selectInitialTree();
    return;
  }
  restoring = true;
  structureControls.disabled = true;
  parameterControls.disabled = true;
  showStatus("Восстанавливаем задачу…");
  try {
    // The tree follows from the stored request alone; it is asked for again, never reconstructed.
    const scheme = (await postJSON("build", JSON.stringify(stored.request))).data;
    if (isViewStateResetting()) return;
    asked = stored.request;
    showTree(scheme, null);
    if (stored.paramSeed !== null) {
      const filled = (await postJSON("variant", JSON.stringify({ ...stored.request, param_seed: stored.paramSeed }))).data;
      if (isViewStateResetting()) return;
      showTree(scheme, filled);
    }
    for (const [id, value] of Object.entries(saved.controls ?? {})) {
      if (!CONTROL_IDS.includes(id)) continue;
      if (byId(id).type === "checkbox") byId(id).checked = value === true;
      else byId(id).value = value;
    }
    for (const prefix of ["structure", "parameter"]) {
      byId(prefix + "-seed-setting").hidden = !byId(prefix + "-seed-mode").checked;
      byId(prefix + "-seed").disabled = !byId(prefix + "-seed-mode").checked;
    }
    showStatus("");
  } catch { if (!isViewStateResetting()) showStatus("Не удалось восстановить сохранённую задачу. Можно построить новую схему.", true); }
  finally { restoring = false; restoreComplete = true; structureControls.disabled = false; parameterControls.disabled = !asked; }
}
void restoreTree();
