"""Pure JSON request dispatch for native Python and a Pyodide worker.

The boundary accepts and returns serialized JSON. Seeds travel as decimal
strings, so integers beyond the Number precision limit never pass through a
parsed JavaScript number. A tree is a pure function of its request — the
configuration and two seeds, of the template and of the parameters — so the
page never sends a tree back. The statement of a task is shown twice: as the
symbolic template on the row of the task's own base instance, and filled by
the values. No network server, Python evaluation, or filesystem route is
exposed here.
"""
from functools import lru_cache
import json
from pathlib import Path
import re
from secrets import randbits
from urllib.parse import parse_qs

import composite_dataset
from template_dataset import core as _native
from composite_dataset.tree import tracer
from composite_dataset.tree.adapter_compiler import compile_adapter
from composite_dataset.tree.config import ConfigError, TreeConfig
from composite_dataset.tree.domains import canonical, exact
from composite_dataset.tree.sampler import sample_tree
from composite_dataset.tree.solve import SolveError, solve_tree
from composite_dataset.tree.task_index import TaskIndex
from composite_dataset.tree.text import INPUTS, STATEMENT, TextError, final_line, frame, heading, render_statement

ROLES = Path(composite_dataset.__file__).resolve().parent / "data" / "task_roles.json"
BUILD = "/api/composite/build"
VARIANT = "/api/composite/variant"
REQUEST = {"split", "width", "depth", "seed", "reuse"}
FIELDS = {BUILD: REQUEST, VARIANT: REQUEST | {"param_seed"}}
ATOMIC_ROUTES = {"/api/catalogue": set(), "/api/template": {"id"}, "/api/generate": {"id", "seed"}}
DECIMAL_SEED = re.compile(r"[0-9]{1,20}")
PROBLEM_ID = re.compile(r"[a-z_]{1,32}/(?:train|test)/[0-9]{1,9}")
MAX_SEED = 2**64 - 1
SEPARATOR = "\n\n"                # between the blocks of the text, as the renderer of the dataset joins them
SLOT_OPEN, SLOT_CLOSE = "⟨", "⟩"  # a slot of a template, as the dataset prints it
SLOT_TEXT = re.compile(r"⟨([^⟨⟩]*)⟩")


def _units(text):
    """The length of a text in UTF-16 units, as JavaScript reads strings."""
    return len(text.encode("utf-16-le")) // 2


class RequestError(ValueError):
    """An invalid request with a fixed, user-facing message."""


def _seed(text):
    if not isinstance(text, str) or not DECIMAL_SEED.fullmatch(text) or int(text) > MAX_SEED:
        raise RequestError("Сид должен быть десятичной строкой от 0 до 18446744073709551615.")
    return int(text)


@lru_cache(maxsize=2)
def _index(split):
    return TaskIndex.build(split, None, roles=str(ROLES))


def _request(path, fields):
    """The configuration, the seed of the template and the seed of the parameters of one request."""
    if not isinstance(fields, dict) or fields.keys() != FIELDS[path]:
        raise RequestError("Некорректный набор полей запроса.")
    split, width, depth, reuse = fields["split"], fields["width"], fields["depth"], fields["reuse"]
    if split not in ("train", "test"):
        raise RequestError("Выберите train или test.")
    if type(width) is not int or not 1 <= width <= 128 or type(depth) is not int or not 2 <= depth <= 12:
        raise RequestError("Ширина — целое число от 1 до 128, глубина — от 2 до 12.")
    if type(reuse) is not bool:
        raise RequestError("Укажите, разрешены ли повторы задач.")
    seed = _seed(fields["seed"])
    param_seed = fields.get("param_seed")
    if param_seed is not None:
        param_seed = _seed(param_seed)
    # The generator counts the height, the levels under the root; the page counts the depth, root and leaves included.
    config = TreeConfig.from_json({"split": split, "width": width, "height": depth - 1, "reuse": reuse})
    return config, seed, param_seed


def _traced(task_id, parameters, native):
    """The places of the parameters in the statement of one row as the tracer finds them, following
    the family code to every number it prints: ``[(start, end, expression, text)]`` over ``native``.
    ``None`` when the tracer does not print this row."""
    try:
        trace = tracer.trace_problem(task_id, parameters, perturb=False)
    except Exception:
        return None
    if trace.error is not None or not trace.text or tracer.fill(trace) != native:
        return None
    places, shift = [], 0
    for slot in trace.slots:
        places.append((slot.start + shift, slot.start + shift + len(slot.native), slot.expression, slot.native))
        shift += len(slot.native) - (slot.end - slot.start)
    return places


def _by_occurrence(task_id, parameters, native):
    """The same for a task whose family code the tracer does not follow: every occurrence of the
    canonical string of a parameter as a separate number. The occurrences of a parameter are kept
    only when a change of its value rewrites the statement in them and nowhere else."""
    domains = _native.describe(task_id)["parameters"]
    row = {name: exact(value) for name, value in parameters.items()}
    own, taken = {}, []
    for name, value in row.items():
        own[name] = tracer._occurrences(native, canonical(value), taken)
        taken.extend(own[name])
    found = []
    for name, value in row.items():
        if not own[name] or _moves_only_own(task_id, domains[name], row, name, native, own[name]):
            found.extend((first, last, name, native[first:last]) for first, last in own[name])
    return sorted(found)


def _moves_only_own(task_id, domain, row, name, native, own):
    """Whether other values of one parameter change the statement in its occurrences and nowhere
    else. True when the domain offers no other value."""
    for alternative in tracer._alternatives(domain, row[name], tracer.BRANCH_CHECKS):
        literal, expected, at = canonical(alternative), [], 0
        for first, last in own:
            expected.extend([native[at:first], literal])
            at = last
        expected.append(native[at:])
        changed = dict(row)
        changed[name] = alternative
        try:
            other = _native.instantiate(task_id, changed)["problem"]
        except Exception:
            return False
        if other != "".join(expected):
            return False
    return True


def _places(task_id, parameters, native):
    """The places of the parameters in the statement of one row by the first path that finds them;
    ``None`` when neither path does."""
    return _traced(task_id, parameters, native) or _by_occurrence(task_id, parameters, native)


@lru_cache(maxsize=8192)
def _symbolic(task_id):
    """The statement of one task as a template, on the row of its own base instance: with the
    dependent numbers standing in slots, or plain when no path finds their places."""
    try:
        row = dict(_native.describe(task_id)["base"])
        native = _native.instantiate(task_id, dict(row))["problem"]
        places = _places(task_id, row, native) or ()
    except Exception:
        return None
    parts, at = [], 0
    for start, end, expression, _ in places:
        parts.extend([native[at:start], SLOT_OPEN + expression + SLOT_CLOSE])
        at = end
    parts.append(native[at:])
    return {"statement": "".join(parts), "slots": tuple(expression for _, _, expression, _ in places)}


def _scheme(tree, index, solution=None):
    """The template of the tree — its nodes and the formula of every edge — and, with ``solution``,
    the numbers of the leaves, the answer of every node and the value every adapter carried to
    the input of a parent. A template alone carries no number."""
    record = tree.to_record()                  # the numbers as canonical text
    numbers = {node["id"]: node["number"] for node in record["nodes"]}
    values = solution.values if solution is not None else {}
    edges = []
    for edge in record["edges"]:
        adapter = compile_adapter(index.sources[edge["source_key"]], index.targets[edge["target_key"]])
        child_number = numbers[edge["child"]]
        edges.append({"child": edge["child"], "parent": edge["parent"], "port": edge["port"], "port_name": edge["port_name"],
                      "formula": f"{edge['port_name']} = {adapter.text(f'Ans_{child_number}')}",
                      "value": values.get(edge["parent"], {}).get("inputs", {}).get(edge["port_name"])})
    by_child = {edge["child"]: edge for edge in edges}
    nodes = []
    for node in record["nodes"]:
        children = list(node["children"])
        task = index.tasks[node["task_id"]]
        nodes.append({"id": node["id"], "number": node["number"], "level": node["level"], "task_id": node["task_id"],
                      "children": children, "inputs": list(task.input_names),
                      "formulas": [by_child[child]["formula"] for child in children],
                      "parameters": record["leaf_parameters"].get(node["id"]) if solution is not None else None,
                      "answer": values.get(node["id"], {}).get("answer"),
                      "tier": "leaf" if not children else (task.tier or "internal")})
    requested = tree.requested                 # the configuration as asked for, before the generator adjusted it
    return {"nodes": nodes, "edges": edges, "warnings": list(tree.warnings),
            "size": {"width": tree.width, "depth": tree.height + 1},
            "requested": {"width": requested["width"], "depth": requested["height"] + 1,
                          "reuse": requested["reuse"]}}


def _statements(statement):
    """By node id: the statement of the subproblem, and for an internal node the formulas of its inputs,
    cut out of the whole text."""
    text, blocks = statement.text, statement.nodes
    result = {}
    for position, item in enumerate(blocks):
        last = position + 1 == len(blocks)
        end = len(text) - len(SEPARATOR) - len(final_line(item.number)) if last else blocks[position + 1].start - len(SEPARATOR)
        head = text[item.start:item.statement].split("\n")
        # An internal node opens with its heading, ``Inputs:``, one line per input and ``Statement:``; a leaf with its heading.
        formulas = head[2:-2] if len(head) > 2 else []
        if formulas and (head[1] != INPUTS or head[-2] != STATEMENT or not all(" = " in line for line in formulas)):
            raise TextError("the block of a subproblem is not printed as expected", reason="tree", node=item.node)
        result[item.node] = {"statement": text[item.statement:end], "formulas": formulas, "tier": item.tier}
    return result


def _slot_values(text, inputs):
    """The value of every slot of a statement on one row of inputs, in the order of the text."""
    row = {name: exact(value) for name, value in inputs.items()}
    out = []
    for match in SLOT_TEXT.finditer(text):
        try:
            value = canonical(tracer.evaluate(match.group(1), row))
        except Exception:
            value = None
        out.append({"expression": match.group(1), "value": value})
    return out


def _filled_spans(task_id, parameters, native):
    """Where the values of the parameters stand in the filled statement of a task on one row:
    ``[{start, end, expression, value}]`` over ``native``.  The offsets count UTF-16 units, as
    JavaScript reads strings.  Empty when no path finds the places on this row."""
    try:
        places = _places(task_id, parameters, native) or ()
    except Exception:
        return []
    spans, units, at = [], 0, 0
    for start, end, expression, value in places:
        units += _units(native[at:start])
        spans.append({"start": units, "end": units + _units(value), "expression": expression, "value": value})
        units += _units(value)
        at = end
    return spans


def composite_response(path, fields):
    """Handle already decoded fields; the keys of a request are checked strictly."""
    config, seed, param_seed = _request(path, fields)
    index = _index(config.split)
    tree = sample_tree(config, seed, index, param_seed=param_seed)
    record = tree.to_record()
    scheme = _scheme(tree, index)
    if path == BUILD:
        # The template shows every statement as the tracer prints it on the base row of its task.
        printed = {node["id"]: _symbolic(node["task_id"]) for node in record["nodes"]}
        by_child = {edge["child"]: edge for edge in scheme["edges"]}
        blocks, formulas, expressions = [], [], []
        nodes = []
        for node in scheme["nodes"]:
            sym = printed[node["id"]]
            statement = sym["statement"] if sym else ""
            expressions.extend(match.group(1) for match in SLOT_TEXT.finditer(statement))
            if node["children"]:
                lines = [by_child[child]["formula"] for child in node["children"]]
                formulas.extend(lines)
                blocks.append("\n".join([heading(node["number"]), INPUTS, *lines, STATEMENT]) + "\n" + statement)
            else:
                blocks.append(heading(node["number"]) + "\n" + statement)
            nodes.append(dict(node, statement=statement,
                              slots=[{"expression": expression} for expression in (sym["slots"] if sym else ())]))
        head = frame(formulas, expressions)
        blocks.append(final_line(scheme["nodes"][-1]["number"]))
        text = SEPARATOR.join([head, *blocks])
        return dict(scheme, nodes=nodes, seed=str(seed), text=text)

    solution = solve_tree(tree, index, timeout_ms=config.policy.node_timeout_ms)
    statement = render_statement(tree, solution, index, config.policy)
    texts = _statements(statement)
    full = _scheme(tree, index, solution)
    nodes = []
    for node in full["nodes"]:
        item = texts[node["id"]]
        # An internal node shows the value of every slot; a leaf — the places of its parameters.
        slots = _slot_values(item["statement"], solution.values[node["id"]]["inputs"]) if node["children"] else []
        spans = [] if node["children"] else _filled_spans(node["task_id"], node["parameters"], item["statement"])
        nodes.append(dict(node, **item, slots=slots, spans=spans))
    return dict(full, nodes=nodes, seed=str(seed), param_seed=str(param_seed), text=statement.text,
                answer=solution.answer)


def _catalogue():
    index = _index("all")
    return {"problems": [{"id": task.task_id, "subject": task.task_id.split("/")[0], "split": task.split}
                         for task in index.tasks.values()]}


def _atomic_response(path, fields):
    try:
        parsed = parse_qs(fields, keep_blank_values=True, strict_parsing=True,
                          max_num_fields=2, errors="strict") if fields else {}
    except ValueError as error:
        raise RequestError("Некорректные параметры запроса.") from error
    if parsed.keys() - ATOMIC_ROUTES[path] or any(len(values) != 1 for values in parsed.values()):
        raise RequestError("Некорректные параметры запроса.")
    if path == "/api/catalogue":
        return _catalogue()

    task_id = parsed.get("id", [""])[0]
    if not PROBLEM_ID.fullmatch(task_id) or task_id not in _index("all").tasks:
        raise RequestError("Введите ID в формате prealgebra/test/11.")
    if path == "/api/template":
        described = _native.describe(task_id)
        symbolic = _symbolic(task_id)
        return {"id": task_id, "subject": described["subject"], "split": described["split"],
                "source_level": described["source_level"],
                "inputs": [{"name": name, "domain": domain} for name, domain in described["parameters"].items()],
                "statement": symbolic["statement"] if symbolic else "",
                "problem_template": symbolic["statement"] if symbolic else ""}

    seed = _seed(parsed["seed"][0]) if "seed" in parsed else randbits(64)
    variant = _native.generate(task_id, seed)
    return {"id": task_id, "seed": str(seed), "problem": variant["problem"], "answer": variant["answer"],
            "parameters": {name: canonical(exact(value)) for name, value in variant["parameters"].items()},
            "spans": _filled_spans(task_id, variant["parameters"], variant["problem"])}


def _serialized(status, payload):
    return status, json.dumps(payload, ensure_ascii=False, allow_nan=False, separators=(",", ":"))


def _error(status, message):
    return _serialized(status, {"error": message})


def dispatch_json(method, path, query="", body=None):
    """Return ``(status: int, raw_json: str)`` for one browser request.

    GET supports catalogue, template and generate of one task. POST supports composite build, the
    template of a tree by the seed of the template, and composite variant, the same template filled
    by the seed of the parameters. Invalid input returns 400, unknown routes and methods 404, and
    failures 500.
    """
    if not all(isinstance(value, str) for value in (method, path, query)):
        return _error(400, "Некорректный адрес запроса.")
    if "?" in path or "#" in path:
        return _error(400, "Передайте параметры отдельно от пути запроса.")
    atomic = method == "GET" and path in ATOMIC_ROUTES
    composite = method == "POST" and path in FIELDS
    if not (atomic or composite):
        return _error(404, "Страница не найдена.")
    try:
        if atomic:
            if body is not None:
                raise RequestError("GET-запрос не должен содержать тело.")
            payload = _atomic_response(path, query)
        else:
            if query:
                raise RequestError("Передайте параметры в теле JSON.")
            fields = json.loads(body) if isinstance(body, str) else None
            if not isinstance(fields, dict):
                raise RequestError("Тело запроса должно быть объектом JSON.")
            payload = composite_response(path, fields)
        return _serialized(200, payload)
    except RequestError as error:
        return _error(400, str(error))
    except ConfigError as error:
        return _error(400, str(error))
    except KeyError:
        if atomic:
            return _error(404, "Задача с таким ID не найдена.")
        return _error(500, "Не удалось обработать запрос.")
    except (SolveError, TextError):
        # The generator refused this tree; another seed of the template gives another one.
        return _error(500, "Не удалось построить это дерево. Постройте новую схему.")
    except Exception:
        # This transport boundary must return a JSON error even if core code fails.
        message = "Не удалось обработать запрос." if composite else "Генератор не смог построить вариант."
        return _error(500, message)
