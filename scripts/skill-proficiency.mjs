import {
    ADVENTURE, BACKGROUND, BACKGROUND_PICKS, BACKGROUND_UPGRADES, FCB_COST, FREE, KNOWLEDGE, MERGED, MODE_A_EXPERT, MODE_A_MASTER, RETIRED,
    backgroundUpgradeLimits, effectiveRanks, emptyAllocation, fcbPurchases, fcbUsed, legacyFormulaIds, movePerformUpgrades, normalizeSkillId, permanentIntelligence, resolveId,
    setFcbPurchase, setSkillTier, skillTier, validateAllocation
} from "./skill-proficiency-rules.mjs";

const MODULE = "ymg-pathfinder";
const FLAG = "skillProficiency";
const SETTINGS = { enabled: "skillProficiencyEnabled", mode: "skillProficiencyMode",
    schema: "skillProficiencySchemaVersion", catalog: "skillProficiencyCatalogVersion",
    mapping: "skillProficiencyMapping" };
const activeModels = new WeakMap();
const sheetViews = new WeakMap();
const protectedRoot = `flags.${MODULE}.${FLAG}`;
const replaceAllocationPath = `flags.${MODULE}.==${FLAG}`;
const labels = { athletics: "Athletics", prf: "Perform", arcana: "Arcana", folklore: "Folklore", nature: "Nature",
    religion: "Religion", society: "Society" };
const localSaves = new Set();
let supported = false;

function applies(actor) {
    return supported && actor?.type === "character" && !actor.pack && game.settings.get(MODULE, SETTINGS.enabled);
}

function stateFor(actor) {
    return movePerformUpgrades(foundry.utils.deepClone(actor.getFlag(MODULE, FLAG) ??
        { ...emptyAllocation(), mode: game.settings.get(MODULE, SETTINGS.mode) }));
}

function intelligenceFor(actor) {
    const permanentTypes = ["base", "untypedPerm", "racial", "inherent"];
    const sources = [];
    for (const item of actor.items) {
        const tattoo = item.type === "equipment" && /^tattoo of vast intelligence(?:\s*\+\d+)?$/i.test(item.name.trim());
        const passive = ["race", "class", "feat"].includes(item.type);
        if ((!tattoo && !passive) || !item.isActive) continue;
        for (const change of item.system.changes ?? []) {
            const type = change.type;
            if (change.target !== "int" || change.operator !== "add" ||
                (tattoo ? type !== "enh" : !permanentTypes.includes(type))) continue;
            const formula = String(change.formula).trim();
            if (!/^[+-]?\d+$/.test(formula)) continue;
            sources.push({ name: item.name, value: Number(formula), type });
        }
    }
    return permanentIntelligence(actor._source.system.abilities?.int?.value ?? 10, sources);
}

function factsFor(actor, state = stateFor(actor)) {
    const classes = actor.items.filter(item => item.type === "class" && item.system.level > 0 &&
        !["racial", "mythic"].includes(item.system.subType));
    classes.sort((left, right) => left.sort - right.sort);
    const startingClass = classes.find(item => item.id === state.startingClass) ?? classes[0];
    const intelligenceDetails = intelligenceFor(actor);
    const race = actor.race;
    const human = [race?.system.tag, race?.name].some(value => value?.trim().toLowerCase() === "human");
    const skillFcb = classes.filter(item => pf1.config.favoredClassTypes.includes(item.subType))
        .reduce((total, item) => total + (item.system.fc?.skill?.value ?? 0), 0);
    return {
        human, skillFcb,
        level: classes.reduce((total, item) => total + item.system.level, 0),
        base: startingClass?.system.skillsPerLevel ?? 0, intelligence: intelligenceDetails.modifier,
        intelligenceDetails, startingClass, classes
    };
}

function buildModel(actor, state = stateFor(actor)) {
    const facts = factsFor(actor, state);
    const source = actor._source.system.skills ?? {};
    const catalog = Object.create(null);
    const groups = Object.create(null);
    const classSkills = new Set(actor.items.filter(item => ["class", "race", "feat"].includes(item.type))
        .flatMap(item => Object.keys(item.system.classSkills ?? {}).filter(id => item.system.classSkills[id] === true)));
    const mapping = Object.fromEntries(Object.entries(game.settings.get(MODULE, SETTINGS.mapping))
        .filter(([source, destination]) => !source.startsWith("cs_") && !String(destination).startsWith("cs_")));
    const classSources = id => {
        const defaults = MERGED[id] ?? [];
        const sources = defaults.filter(key => (mapping[key] ?? id) === id);
        return [id, ...sources, ...Object.keys(mapping).filter(key => mapping[key] === id)];
    };
    for (const id of [...ADVENTURE, "prf"]) {
        const stored = source[id] ?? {};
        const ability = id === "athletics" ? "str" : KNOWLEDGE.includes(id) ? "int" : stored.ability ?? "int";
        const name = labels[id] ?? game.i18n.localize(pf1.config.skills[id] ?? id);
        catalog[id] = { id, name, ability, background: id === "prf", acp: id === "athletics" || (stored.acp ?? false),
            rt: KNOWLEDGE.includes(id) || (stored.rt ?? false), cs: classSources(id).some(key => classSkills.has(key)) };
    }
    for (const [category, label] of Object.entries(BACKGROUND)) {
        const parent = source[category] ?? {};
        groups[category] = { name: label, ability: parent.ability ?? "int", acp: false, rt: true, cs: false, subSkills: {} };
        for (const [id, skill] of Object.entries(parent.subSkills ?? {})) {
            catalog[`${category}.${id}`] = { id: `${category}.${id}`, category, name: skill.name ?? id,
                ability: skill.ability ?? parent.ability ?? "int", acp: skill.acp ?? false, rt: skill.rt ?? true,
                cs: classSkills.has(category) || classSkills.has(`${category}.${id}`), background: true };
        }
    }
    const specialtyErrors = [];
    for (const specialty of Array.isArray(state.specialties) ? state.specialties : []) {
        const { id, category, name, ability = "int" } = specialty ?? {};
        if (typeof id !== "string" || !/^\w+\.ymg-[\w-]+$/.test(id) || id.split(".")[0] !== category ||
            !Object.hasOwn(groups, category) || typeof name !== "string" || !name.trim() || name.length > 100 ||
            !["str", "dex", "con", "int", "wis", "cha"].includes(ability) || Object.hasOwn(catalog, id)) {
            specialtyErrors.push("A background specialty has an invalid or duplicate ID, category, name, or ability.");
            continue;
        }
        catalog[id] = { id, category, name: name.trim(), ability, acp: false, rt: true, background: true,
            cs: classSkills.has(category) || classSkills.has(id) };
    }
    const { errors, limit, training } = validateAllocation(state, facts, catalog);
    const mode = game.settings.get(MODULE, SETTINGS.mode);
    if (state.mode !== mode) errors.push(`The GM must approve reallocation to Model ${mode}.`);
    if (state.startingClass && !facts.classes.some(item => item.id === state.startingClass)) {
        errors.push("The recorded starting class is missing. Ask the GM to correct it.");
    }
    errors.push(...specialtyErrors);
    return { state, facts, catalog, groups, limit, training, errors, mapping, mode };
}

function project(actor) {
    if (!applies(actor)) return;
    const model = buildModel(actor);
    if (model.facts.level < 1) {
        activeModels.delete(actor);
        return;
    }
    const projected = { ...model.groups };
    for (const skill of Object.values(model.catalog)) {
        const tier = skillTier(skill.id, model.state, !model.errors.length);
        const record = { ...skill, tier, rank: effectiveRanks(model.facts.level, tier), mod: 0 };
        if (skill.category) projected[skill.category].subSkills[skill.id.split(".")[1]] = record;
        else projected[skill.id] = { ...projected[skill.id], ...record };
    }
    actor.system.skills = projected;
    activeModels.set(actor, model);
}

function resolvedSkill(actor, id, { task } = {}) {
    const model = activeModels.get(actor);
    if (!applies(actor) || !model) return { status: "native", id };
    if (task === "jump" && ["acr", "athletics"].includes(id)) id = "athletics";
    if (task === "restraints" && id === "esc") id = "acr";
    if (task === "spellcraft" && id === "spl") id = "arcana";
    return resolveId(id, model.catalog, model.mapping);
}

function warnResult(result) {
    const guidance = { apr: "Ask the GM for a price or a relevant Craft, Profession, or Lore check.",
        esc: "Use Acrobatics for restraints or the combat maneuver route for grapples.",
        spl: "Use trained Arcana for a spell-identification or other approved magic task." };
    ui.notifications.warn(`${result.id}: ${guidance[result.id] ?? result.message ?? "This skill is unavailable. Review the referenced entry."}`);
    return result;
}

function roll(wrapper, id, options = {}) {
    const result = resolvedSkill(this, id, options);
    if (result.status === "native") return wrapper(id, options);
    if (!this.isOwner) return warnResult({ status: "permission", id, message: "You do not own this actor." });
    if (result.status !== "ok") return warnResult(result);

    const skill = this.getSkillInfo(result.id);
    const everyday = options.task === "everydayRecall" && KNOWLEDGE.includes(result.id) && !skill.rank;
    if (everyday && !game.user.isGM) {
        return warnResult({ status: "permission", id, message: "Ask the GM to run this everyday recall check." });
    }
    if (!skill.rank && (skill.rt || options.task === "spellcraft") && !everyday && !options.abilityException) {
        return warnResult({ status: "untrained", id: result.id, message: "This check requires training." });
    }
    if (options.abilityException && !game.user.isGM) {
        return warnResult({ status: "permission", id, message: "Ask the GM to verify the ability that allows this check." });
    }
    const bonus = everyday ? [
        options.bonus, `${effectiveRanks(activeModels.get(this).facts.level, "Trained")}[Everyday recall]`
    ].filter(Boolean).join(" + ") : options.bonus;
    const task = options.task ?? { clm: "climb", swm: "swim" }[result.requested];
    const unsafe = legacyFormulaIds(bonus);
    if (unsafe.length) return warnResult({ status: "review-required", id: unsafe.join(", "),
        message: "Update the situational bonus to use current skill references." });
    return wrapper(result.id, { ...options, task, bonus });
}

function findReferences(value, path = "", found = []) {
    if (typeof value === "string") {
        const ids = legacyFormulaIds(value);
        const target = value.match(/^skill\.~?([\w-]+)/)?.[1];
        if (target && (RETIRED.has(target) || target.startsWith("cs_") ||
            Object.values(MERGED).flat().includes(target))) ids.push(target);
        if (/spellcraft|escape artist|appraise/i.test(value) &&
            /description|prereq|require|condition|script|note|formula/i.test(path)) {
            const prose = value.match(/spellcraft|escape artist|appraise/ig);
            ids.push(...prose.map(text => text.toLowerCase()));
        }
        if (ids.length) found.push({ path, ids: [...new Set(ids)] });
    } else if (value && typeof value === "object") {
        for (const [key, child] of Object.entries(value)) findReferences(child, path ? `${path}.${key}` : key, found);
    }
    return found;
}

function preview(actor) {
    const model = buildModel(actor);
    const sourceSkills = actor._source.system.skills ?? {};
    const entries = [];
    for (const [key, record] of Object.entries(sourceSkills)) {
        if (key.startsWith("cs_")) continue;
        for (const [id, skill] of [[key, record], ...Object.entries(record?.subSkills ?? {})
            .map(([sub, data]) => [`${key}.${sub}`, data])]) {
            if (!skill?.rank) continue;
            const result = resolveId(id, model.catalog, model.mapping);
            const candidates = result.status === "ok" ? [result.id] : [];
            entries.push({ id, rank: skill.rank, candidates, retired: RETIRED.has(id), name: skill.name ?? id });
        }
    }
    const items = Array.from(actor.items).flatMap(item => {
        const references = findReferences(item._source.system);
        return references.length ? [{ id: item.id, name: item.name, references }] : [];
    });
    const classSources = actor.items.filter(item => ["class", "race", "feat"].includes(item.type))
        .map(item => ({ name: item.name, skills: Object.keys(item.system.classSkills ?? {})
            .filter(id => !id.startsWith("cs_") && item.system.classSkills[id]) }));
    return { source: "core", targetVersion: 1, entries, items, classSources };
}

function same(a, b) {
    return JSON.stringify(a) === JSON.stringify(b);
}

function checkSave(actor, next, expected, user) {
    if (!applies(actor) || !user?.active || !actor.testUserPermission(user, "OWNER")) {
        throw new Error("You do not have permission to edit this actor's skill allocation.");
    }
    const current = stateFor(actor);
    if (current.revision !== expected) throw new Error("The allocation changed. Reopen the editor and try again.");
    const defaultClass = factsFor(actor, current).startingClass?.id;
    if (!user.isGM && (["adjustments", "grandfathered", "migration", "decisions"].some(key =>
        !same(current[key], next[key])) || (!same(current.startingClass, next.startingClass) &&
            (current.startingClass || next.startingClass !== defaultClass)))) {
        throw new Error("Those fields require GM approval.");
    }
    const model = buildModel(actor, next);
    if (model.errors.length) throw new Error(model.errors.join(" "));
    if (model.facts.level < 1) throw new Error("Add a class level before allocating skills.");
}

async function saveAllocation(actor, next, expected) {
    if (localSaves.has(actor.uuid)) throw new Error("An allocation save is already in progress.");
    checkSave(actor, next, expected, game.user);
    localSaves.add(actor.uuid);
    try {
        const replacement = { ...next, startingClass: next.startingClass ?? factsFor(actor).startingClass?.id,
            revision: expected + 1, editId: foundry.utils.randomID() };
        const updated = await actor.update({ [replaceAllocationPath]: replacement }, {
            ymgSkillAllocation: { expected, replacement }, diff: false
        });
        if (!updated || actor.getFlag(MODULE, FLAG)?.editId !== replacement.editId) {
            throw new Error("The skill allocation could not be saved. Reopen the editor and try again.");
        }
    } finally {
        localSaves.delete(actor.uuid);
    }
}

function save(actor, next, expected) {
    if (!globalThis.navigator?.locks) return saveAllocation(actor, next, expected);
    return navigator.locks.request(`${MODULE}:skill-allocation:${game.world.id}:${actor.uuid}`,
        () => saveAllocation(actor, next, expected));
}

function getRank(actor, id, { itemId, prerequisite } = {}) {
    const result = resolvedSkill(actor, id);
    if (result.status === "native") return { ...result, rank: actor.getSkillInfo(id).rank };
    const entry = itemId && prerequisite && actor.getFlag(MODULE, FLAG)?.grandfathered?.find(record =>
        record.itemId === itemId && record.prerequisite === prerequisite && record.skillId === id &&
        (!record.expires || record.expires > Date.now()));
    if (entry) return { status: "grandfathered", itemId, prerequisite };
    if (result.status !== "ok") return { ...result, status: "review-required" };
    const skill = actor.getSkillInfo(result.id);
    return { ...result, rank: skill.rank, tier: skill.tier, classSkill: skill.cs, modifier: skill.mod };
}

function getUnlockRank(actor, id, itemId) {
    const result = getRank(actor, id);
    if (result.status !== "ok") return result;
    const item = actor.items.get(itemId);
    if (item?.type !== "feat" || !/^signature skill(?:\s*\(|$)/i.test(item.name)) return result;
    return { ...result, unlockRank: result.rank ? activeModels.get(actor).facts.level : 0 };
}

function element(tag, content, attributes = {}) {
    const node = document.createElement(tag);
    if (content !== undefined) node.textContent = content;
    for (const [key, value] of Object.entries(attributes)) node.setAttribute(key, value);
    return node;
}

function button(label, action) {
    const control = element("button", label, { type: "button" });
    control.addEventListener("click", async event => {
        event.preventDefault();
        event.stopPropagation();
        try {
            await action();
        } catch (error) {
            ui.notifications.error(error.message);
        }
    });
    return control;
}

function select(options) {
    const control = element("select");
    for (const [id, name] of options) control.append(element("option", name, { value: id }));
    return control;
}

function description(skill) {
    return skill.category ? `${BACKGROUND[skill.category]} (${skill.name})` : skill.name;
}

function trainingBreakdown(model) {
    if (!model?.training) return null;
    const { facts, state, training } = model;
    return {
        ...training,
        startingClass: facts.startingClass?.name ?? null,
        classBase: facts.base,
        level: facts.level,
        intelligence: facts.intelligenceDetails,
        ordinaryUsed: state.ordinary.length,
        backgroundUsed: state.background.length,
        automatic: FREE.length,
        fcbSpent: fcbUsed(state),
        fcbAvailable: facts.skillFcb
    };
}

function renderTrainingBreakdown(model, view) {
    const report = trainingBreakdown(model);
    if (!report) return null;
    const details = element("details");
    details.open = Boolean(view.trainingOpen);
    details.addEventListener("toggle", () => { if (details.isConnected) view.trainingOpen = details.open; });
    details.append(element("summary", "How Trained is calculated"));
    const { intelligence } = report;
    const signed = value => value < 0 ? String(value) : `+${value}`;
    const entries = [
        [`${report.startingClass ?? "Starting class"} base choices`, report.classBase],
        [`Permanent Intelligence ${intelligence.score} (base ${intelligence.baseScore})`, signed(intelligence.modifier)],
        ["Class and Intelligence subtotal (minimum 1)", report.classAndIntelligence],
        [`Level ${report.level} progression`, signed(report.levelChoices)],
        ["Human bonus", signed(report.humanChoice)],
        ["GM adjustments", signed(report.adjustment)],
        ["Ordinary Trained choices", `${report.ordinaryUsed} / ${report.allowed}`]
    ];
    const list = element("ul");
    for (const [label, value] of entries) list.append(element("li", `${label} · ${value}`));
    for (const source of intelligence.sources) {
        list.append(element("li", `${source.name} · ${signed(source.value)} Intelligence${source.applied ? "" : " (does not stack)"}`));
    }
    details.append(list);
    return details;
}

function counters(model, background) {
    const { limit, state, facts } = model;
    if (!limit) return element("p", "Allocation needs review.");
    const sharedTraining = state.ordinary.filter(id => model.catalog[id]?.background).length;
    const backgroundLimits = backgroundUpgradeLimits(facts.level, state.backgroundMaster.length);
    const pointsUsed = state.expert.length + 3 * state.master.length;
    const pointModel = state.mode === "B";
    const caps = pointModel ? {
        expert: facts.level >= 4 ? Math.max(0, limit.points - 3 * state.master.length) : 0,
        master: facts.level >= 5 ? Math.max(0, Math.floor((limit.points - state.expert.length) / 3)) : 0
    } : limit;
    const entries = background ? [
        ["Trained", state.background.length, limit.background],
        ["Expert", state.backgroundExpert.length, backgroundLimits.expert],
        ["Master", state.backgroundMaster.length, backgroundLimits.master]
    ] : [
        ["Trained", state.ordinary.length, limit.ordinary],
        ["Expert", state.expert.length, caps.expert],
        ["Master", state.master.length, caps.master]
    ];
    const wrapper = element("div");
    const totals = element("dl", undefined, { class: "ymg-skill-counters", "aria-live": "polite" });
    for (const [name, used, allowed] of entries) {
        const cell = element("div", undefined, { class: used > allowed ? "ymg-skill-over-budget" : "" });
        cell.append(element("dt", name), element("dd", `${used} / ${allowed}`));
        totals.append(cell);
    }
    const fcb = fcbUsed(state);
    const fcbCell = element("div", undefined, { class: fcb > facts.skillFcb ? "ymg-skill-over-budget" : "" });
    fcbCell.title = "Favored class bonuses assigned to skills";
    fcbCell.append(element("dt", "Skill FCB"), element("dd", `${fcb} / ${facts.skillFcb}`));
    totals.append(fcbCell);
    wrapper.append(totals);
    const next = (background ? [...BACKGROUND_PICKS, ...BACKGROUND_UPGRADES]
        : [5, 10, 15, 20, ...(pointModel ? [4, 5] : [...MODE_A_EXPERT, ...MODE_A_MASTER])])
        .filter(level => level > facts.level).sort((left, right) => left - right)[0];
    const notes = background ? [
        "Background training choices",
        sharedTraining ? `${sharedTraining} also trained with ordinary choices` : ""
    ] : [
        `${FREE.length} automatic skills`,
        facts.human ? "+1 human training choice included" : "",
        sharedTraining ? `${sharedTraining} ordinary choices used on background skills` : "",
        pointModel ? `${pointsUsed} / ${limit.points} upgrade points` : ""
    ];
    if (next) notes.push(`Next unlock at level ${next}`);
    wrapper.append(element("p", notes.filter(Boolean).join(" · "), { class: "ymg-skill-hint" }));
    return wrapper;
}

function fcbPicker(skill, tier, model, change) {
    const purchases = fcbPurchases(model.state, skill.id);
    const next = { Untrained: "Trained", Trained: "Expert", Expert: "Master" }[tier];
    const options = [["", "Skill FCB"]];
    if (next && model.facts.skillFcb >= FCB_COST[next]) options.push([next, `${next} (${FCB_COST[next]} FCB)`]);
    if (purchases.length) options.push([purchases.at(-1), `Undo FCB ${purchases.at(-1)}`]);
    if (options.length === 1) return null;
    const picker = select(options);
    picker.setAttribute("aria-label", `${description(skill)} favored class bonus`);
    picker.dataset.skillFcb = skill.id;
    picker.addEventListener("change", () => {
        if (picker.value) change(skill, picker.value);
    });
    return picker;
}

function skillTable(actor, model, draft, background, onTier, onFcb) {
    const table = element("table", undefined, { class: "ymg-skill-table" });
    const head = table.createTHead().insertRow();
    const columns = ["Skill", "Ability", "Tier", "Ranks", "Class skill"];
    if (!draft) columns.push("Modifier", "Roll");
    for (const label of columns) head.append(element("th", label, { scope: "col" }));
    const body = table.createTBody();
    const skills = Object.values(model.catalog).filter(skill => Boolean(skill.background) === background)
        .sort((left, right) => description(left).localeCompare(description(right)));
    if (!skills.length) return element("p", "This character has no background specialties yet.");
    for (const skill of skills) {
        const row = body.insertRow();
        row.dataset.skillId = skill.id;
        const info = draft ? skill : actor.getSkillInfo(skill.id);
        const title = description(skill);
        const tier = draft ? skillTier(skill.id, draft) : info.tier;
        const ranks = draft ? effectiveRanks(model.facts.level, tier) : info.rank;
        row.append(element("th", title, { scope: "row" }), element("td", skill.ability.toUpperCase()));
        const tierCell = row.insertCell();
        if (draft) {
            const options = ["Untrained", "Trained", "Expert", "Master"]
                .filter(choice => choice !== "Untrained" || !FREE.includes(skill.id));
            const picker = select(options.map(choice => [choice, choice]));
            picker.setAttribute("aria-label", `${title} tier`);
            picker.dataset.skillTier = skill.id;
            picker.value = tier;
            picker.addEventListener("change", () => onTier(skill, picker.value));
            const controls = element("div", undefined, { class: "ymg-skill-tier-controls" });
            controls.append(picker);
            const fcb = fcbPicker(skill, tier, model, onFcb);
            if (fcb) controls.append(fcb);
            tierCell.append(controls);
        } else {
            tierCell.textContent = tier;
        }
        if (fcbPurchases(model.state, skill.id).length) tierCell.append(element("small", "Uses FCB", { class: "ymg-skill-hint" }));
        row.append(element("td", ranks), element("td", info.cs ? "Yes" : "—"));
        if (draft) continue;
        row.append(element("td", info.mod >= 0 ? `+${info.mod}` : info.mod));
        const controls = row.insertCell();
        controls.append(button("Roll", () => actor.rollSkill(skill.id)));
        if (game.user.isGM && KNOWLEDGE.includes(skill.id) && !info.rank) {
            controls.append(button("Everyday recall", () => actor.rollSkill(skill.id, { task: "everydayRecall" })));
        }
    }
    return table;
}

function reviewPanel(actor, state, onConfirm) {
    const report = preview(actor);
    const panel = element("div");
    const ranks = element("ul");
    for (const entry of report.entries) {
        const destinations = entry.candidates.map(id => labels[id] ?? game.i18n.localize(pf1.config.skills[id] ?? id));
        ranks.append(element("li", `${entry.name} · ${entry.rank} legacy ranks · ${destinations.join(" / ") ||
            (entry.retired ? "Retired" : "Review required")}`));
    }
    panel.append(element("h3", "Legacy ranks"), ranks);
    if (!report.entries.length) panel.append(element("p", "No purchased ranks found."));
    const groups = new Map();
    for (const entry of report.entries) for (const id of entry.candidates) {
        if (!groups.has(id)) groups.set(id, []);
        groups.get(id).push(entry.id);
    }
    for (const [id, sources] of groups) if (sources.length > 1) {
        panel.append(element("p", `${sources.join(", ")} suggest the same skill (${labels[id] ?? id}).`));
    }
    panel.append(element("h3", "Class-skill sources"));
    for (const item of report.classSources) panel.append(element("p", `${item.name} · ${item.skills.join(", ")}`));
    panel.append(element("h3", "References requiring review"));
    for (const item of report.items) {
        panel.append(element("h4", item.name));
        const refs = element("ul");
        for (const reference of item.references) refs.append(element("li", `${reference.path} · ${reference.ids.join(", ")}`));
        panel.append(refs);
    }
    if (!report.items.length) panel.append(element("p", "No legacy item references found."));
    panel.append(button("Mark Core PF1 review complete", () => {
        state.migration = { source: report.source, sourceVersion: game.system.version,
            targetVersion: report.targetVersion, reviewedAt: new Date().toISOString(), items: report.items };
        onConfirm();
    }));
    return panel;
}

function specialtyEditor(model, view, render) {
    const state = view.draft;
    const wrapper = element("div", undefined, { class: "ymg-skill-specialties" });
    if (!view.specialtyOpen) return wrapper;
    const controls = element("div", undefined, { class: "ymg-skill-controls" });
    const category = select(Object.entries(BACKGROUND));
    category.setAttribute("aria-label", "Specialty category");
    const name = element("input", undefined, { type: "text", placeholder: "Specialty name", "aria-label": "Specialty name", maxlength: "100" });
    const ability = select(["int", "wis", "cha", "str", "dex", "con"].map(id => [id, id.toUpperCase()]));
    ability.setAttribute("aria-label", "Specialty ability");
    const checkName = (value, group, except) => {
        const trimmed = value.trim();
        if (!trimmed) throw new Error("Enter a specialty name.");
        if (Object.values(model.catalog).some(skill => skill.id !== except && skill.category === group &&
            skill.name.toLowerCase() === trimmed.toLowerCase())) throw new Error("That specialty already exists.");
        return trimmed;
    };
    controls.append(category, name, ability, button("Add specialty", () => {
        state.specialties.push({ id: `${category.value}.ymg-${foundry.utils.randomID()}`, category: category.value,
            name: checkName(name.value, category.value), ability: ability.value });
        view.specialtyOpen = false;
        render();
    }), button("Close", () => { view.specialtyOpen = false; render(); }));
    wrapper.append(controls);
    for (const specialty of state.specialties) {
        const row = element("div", undefined, { class: "ymg-skill-controls" });
        const rename = element("input", undefined, { type: "text", value: specialty.name, maxlength: "100" });
        rename.setAttribute("aria-label", `Rename ${specialty.name}`);
        row.append(rename, button("Rename", () => {
            specialty.name = checkName(rename.value, specialty.category, specialty.id);
            render();
        }));
        wrapper.append(row);
    }
    return wrapper;
}

function gmAllocation(actor, model, view, render) {
    const state = view.draft;
    const details = element("details");
    details.open = view.gmOpen;
    details.addEventListener("toggle", () => { if (details.isConnected) view.gmOpen = details.open; });
    details.append(element("summary", "GM adjustments and PF1 review"));
    if (model.mode !== state.mode) details.append(button(`Reallocate to Model ${model.mode}`, () => {
        state.mode = model.mode;
        state.expert = [];
        state.master = [];
        render();
    }));
    const classPicker = select(model.facts.classes.map(item => [item.id, item.name]));
    classPicker.value = state.startingClass ?? model.facts.startingClass?.id;
    classPicker.setAttribute("aria-label", "Starting class");
    classPicker.addEventListener("change", () => { state.startingClass = classPicker.value; render(); });
    const amount = element("input", undefined, { type: "number", placeholder: "Choices", "aria-label": "Training adjustment" });
    const reason = element("input", undefined, { type: "text", placeholder: "Adjustment reason", "aria-label": "Adjustment reason" });
    const adjustment = element("div", undefined, { class: "ymg-skill-controls" });
    adjustment.append(classPicker, amount, reason, button("Log adjustment", () => {
        if (!amount.value || !Number.isSafeInteger(Number(amount.value)) || !reason.value.trim()) {
            throw new Error("Enter a whole number and an adjustment reason.");
        }
        state.adjustments.push({ amount: Number(amount.value), reason: reason.value.trim(),
            userId: game.user.id, date: new Date().toISOString() });
        render();
    }));
    details.append(adjustment);
    for (const entry of state.adjustments) details.append(element("p", `${entry.amount} · ${entry.reason}`));
    const review = element("div");
    details.append(button("Review Core PF1 skill references", () => {
        review.replaceChildren(reviewPanel(actor, state, render));
    }), review);
    if (state.migration?.source === "core") details.append(element("p", "Core PF1 review completed."));
    return details;
}

function gmSkillReview(app, actor, model) {
    const wrapper = element("div");
    const issues = preview(actor).items;
    if (issues.length) wrapper.append(element("p", `${issues.length} item(s) reference legacy skills. Review them in Edit skills → GM adjustments and PF1 review.`));
    const magicItems = actor.items.filter(item => item.type === "consumable" &&
        ["wand", "staff", "scroll"].includes(item.system.subType) && item.actions?.size);
    if (!magicItems.length) return wrapper;

    const review = element("details");
    review.append(element("summary", "Magic item eligibility"));
    for (const item of magicItems) for (const action of item.actions.values()) {
        if (!item.system.identified && !game.user.isGM) continue;
        const approved = model.state.grandfathered.some(record => record.itemId === item.id &&
            record.actionId === action.id && record.prerequisite === "activation-eligibility" &&
            (!record.expires || record.expires > Date.now()));
        if (approved) continue;
        const line = element("div", undefined, { class: "ymg-skill-controls" });
        const reason = element("input", undefined, { type: "text", placeholder: "Spell list or specific exception",
            "aria-label": `Eligibility for ${item.name}: ${action.name}` });
        line.append(element("span", `${item.name} · ${action.name}`), reason, button("Record eligibility", async () => {
            await recordReview(actor, { itemId: item.id, actionId: action.id,
                prerequisite: "activation-eligibility", reason: reason.value });
            app.render();
        }));
        review.append(line);
    }
    if (review.childElementCount > 1) wrapper.append(review);
    return wrapper;
}

function renderSheet(app, html) {
    const actor = app.actor ?? app.document;
    if (!applies(actor)) return;
    const root = html?.querySelector ? html : html?.[0];
    const tab = root?.querySelector('.tab[data-tab="skills"][data-group="primary"]');
    const savedModel = activeModels.get(actor);
    if (!tab || !savedModel) return;

    const view = sheetViews.get(app) ?? { background: false, scroll: [0, 0] };
    sheetViews.set(app, view);
    const editable = actor.isOwner && app.isEditable !== false;
    if (!editable) view.draft = null;
    const panel = element("div", undefined, { class: "ymg-skill-proficiency" });
    panel.addEventListener("change", event => event.stopPropagation());
    panel.addEventListener("keydown", event => {
        if (event.key === "Enter" && event.target instanceof HTMLInputElement) event.preventDefault();
    });
    tab.replaceChildren(panel);

    const startDraft = () => {
        view.draft ??= stateFor(actor);
        view.draft.startingClass ??= factsFor(actor).startingClass?.id;
    };
    const render = (focusSkill, focusTarget = "tier") => {
        const previous = panel.querySelector(".ymg-skill-scroll");
        if (previous) view.scroll[Number(previous.dataset.background)] = previous.scrollTop;
        const { draft, background } = view;
        const model = draft ? buildModel(actor, draft) : activeModels.get(actor);
        const toolbar = element("div", undefined, { class: "ymg-skill-toolbar" });
        const navigation = element("div", undefined, { class: "ymg-skill-tabs", role: "group", "aria-label": "Skill categories" });
        for (const [label, value] of [["Adventure", false], ["Background", true]]) {
            const control = button(label, () => {
                view.background = value;
                render();
                panel.querySelector('[aria-pressed="true"]')?.focus();
            });
            control.setAttribute("aria-pressed", String(background === value));
            navigation.append(control);
        }
        toolbar.append(navigation);
        if (editable && !draft) toolbar.append(button("Edit skills", () => { startDraft(); render(); }));
        if (draft) {
            const saveButton = button("Save", async () => {
                view.saving = true;
                render();
                try {
                    await save(actor, draft, draft.revision);
                    view.draft = null;
                    view.specialtyOpen = false;
                    ui.notifications.info("Skill allocation saved.");
                    app.render();
                } finally {
                    view.saving = false;
                    if (panel.isConnected) render();
                }
            });
            saveButton.disabled = Boolean(model.errors.length || view.saving);
            if (model.errors.length) saveButton.title = model.errors.join(" ");
            const cancel = button("Cancel", () => { view.draft = null; view.specialtyOpen = false; render(); });
            cancel.disabled = Boolean(view.saving);
            toolbar.append(saveButton, cancel);
        }
        const scroller = element("div", undefined, { class: "ymg-skill-scroll", tabindex: "0",
            role: "region", "aria-label": background ? "Background skills" : "Adventuring skills" });
        scroller.dataset.background = String(Number(background));
        scroller.inert = Boolean(view.saving);
        if (model.errors.length) scroller.append(element("p", model.errors.join(" "), { role: "alert", class: "ymg-skill-error" }));
        if (!background) {
            const breakdown = renderTrainingBreakdown(model, view);
            if (breakdown) scroller.append(breakdown);
        }
        if (game.user.isGM && draft) scroller.append(gmAllocation(actor, model, view, render));
        if (game.user.isGM && !draft && !background) scroller.append(gmSkillReview(app, actor, model));
        if (background && editable && !view.specialtyOpen) {
            scroller.append(button("Add skill", () => {
                startDraft();
                view.specialtyOpen = true;
                render();
                panel.querySelector('input[aria-label="Specialty name"]')?.focus();
            }));
        }
        if (background && draft) scroller.append(specialtyEditor(model, view, render));
        scroller.append(skillTable(actor, model, draft, background, (skill, tier) => {
            view.draft = setSkillTier(draft, skill, tier, model.limit);
            render(skill.id);
        }, (skill, tier) => {
            view.draft = setFcbPurchase(draft, skill.id, tier);
            render(skill.id, "fcb");
        }));
        scroller.addEventListener("scroll", () => { view.scroll[Number(background)] = scroller.scrollTop; });
        panel.replaceChildren(toolbar, counters(model, background), scroller);
        scroller.scrollTop = view.scroll[Number(background)];
        if (focusSkill) {
            const escaped = CSS.escape(focusSkill);
            const target = scroller.querySelector(`[data-skill-${focusTarget}="${escaped}"]`) ??
                scroller.querySelector(`[data-skill-tier="${escaped}"]`);
            target?.focus({ preventScroll: true });
        }
    };
    render();
}

function actorUpdate(actor, changed, options, userId) {
    if (!applies(actor)) return;
    const flattened = foundry.utils.flattenObject(changed);
    const touchesAllocation = Object.keys(flattened).some(key =>
        [protectedRoot, replaceAllocationPath, `flags.==${MODULE}`, "==flags"].some(path =>
            key === path || key.startsWith(`${path}.`)) ||
        [`flags.${MODULE}.-=${FLAG}`, `flags.-=${MODULE}`, "flags", "-=flags"].includes(key));
    if (touchesAllocation) {
        const data = options.ymgSkillAllocation;
        try {
            if (!data || !same(foundry.utils.getProperty(foundry.utils.expandObject(changed), replaceAllocationPath), data.replacement)) {
                throw new Error("Edit skill choices through the proficiency allocator.");
            }
            checkSave(actor, data.replacement, data.expected, game.users.get(userId));
        } catch (error) {
            ui.notifications.error(error.message);
            return false;
        }
    }
    if (Object.keys(flattened).some(key => key === "system.skills" || key.startsWith("system.skills."))) {
        ui.notifications.warn("Edit skills in the proficiency allocator. This update would change the original PF1 skills.");
        return false;
    }
}

function canActivate(actor, item, action) {
    if (item.type !== "consumable" || !["wand", "staff", "scroll"].includes(item.system.subType)) return true;
    const entry = actor.getFlag(MODULE, FLAG)?.grandfathered?.find(record =>
        record.itemId === item.id && record.actionId === action.id && record.prerequisite === "activation-eligibility" &&
        (!record.expires || record.expires > Date.now()));
    if (entry) return true;
    warnResult({ status: "review-required", id: item.name,
        message: "The GM must record spell-list eligibility or a specific class or item exception for this action." });
    return false;
}

async function recordReview(actor, { itemId, actionId, prerequisite, skillId, reason, minutes } = {}) {
    if (!game.user.isGM) throw new Error("Only the GM can record a rule review.");
    const item = actor.items.get(itemId);
    if (!item || (actionId && !item.actions?.get(actionId)) || !prerequisite?.trim() || !reason?.trim() ||
        (minutes !== undefined && (!Number.isFinite(minutes) || minutes <= 0))) {
        throw new Error("Select the affected item and action or entry, then document the verified rule.");
    }
    if (prerequisite === "activation-eligibility" && !actionId) throw new Error("Activation approval requires an action.");
    const state = stateFor(actor);
    state.grandfathered = state.grandfathered.filter(entry => entry.itemId !== itemId ||
        entry.actionId !== actionId || entry.prerequisite !== prerequisite || entry.skillId !== skillId);
    state.grandfathered.push({ itemId, actionId, prerequisite, skillId, reason: reason.trim(),
        userId: game.user.id, recordedAt: Date.now(), expires: minutes ? Date.now() + minutes * 60_000 : null });
    await save(actor, state, state.revision);
}

function actionReview(use) {
    if (!activeModels.has(use.actor) || !applies(use.actor)) return true;
    const item = use.item;
    const action = use.action;
    if (!item || !action) return true;
    if (!canActivate(use.actor, item, action)) return false;
    const source = action.toObject?.() ?? action;
    const actionRefs = findReferences(source).filter(entry => !/^description/.test(entry.path));
    const prerequisites = findReferences(item._source.system).filter(entry => /prereq|require/.test(entry.path.toLowerCase()));
    const scripts = findReferences(item._source.system).filter(entry => /script/.test(entry.path.toLowerCase()));
    const refs = [...actionRefs, ...prerequisites, ...scripts];
    const overrides = use.actor.getFlag(MODULE, FLAG)?.grandfathered ?? [];
    const unresolved = refs.filter(entry => !overrides.some(record =>
        record.itemId === item.id && record.prerequisite === entry.path &&
        (!record.actionId || record.actionId === action.id) && (!record.expires || record.expires > Date.now())));
    if (!unresolved.length) return true;
    warnResult({ status: "review-required", id: item.name,
        message: `Ask the GM to review ${unresolved.map(entry => entry.path).join(", ")} before activating this item.` });
    return false;
}

const legacySkillLabels = {
    cs_acr: "Acr", cs_ath: "Ath", cs_fin: "Fin", cs_inf: "Inf", cs_nat: "Nat", cs_per: "Per",
    cs_prf: "Prf", cs_reg: "Reg", cs_soc: "Soc", cs_spl: "Spl", cs_ste: "Ste", cs_sur: "Sur",
    cs_lin: "Lin", cs_craft: "Craft"
};

function labelUnregisteredSkills(actor) {
    const skills = actor.system.skills;
    if (!skills) return;
    for (const [id, skill] of Object.entries(skills)) {
        if (Object.hasOwn(pf1.config.skills, id)) continue;
        if (!skill || typeof skill !== "object") {
            delete skills[id];
            continue;
        }
        if (typeof skill.name === "string" && skill.name.trim()) continue;
        const label = legacySkillLabels[id];
        skill.name = label ? `Legacy ${game.i18n.localize(`YMGPathfinder.CSSkill${label}`)}` : id;
    }
}

function registerWrappers() {
    const actor = "pf1.documents.actor.ActorPF.prototype";
    libWrapper.register(MODULE, `${actor}._prepareClassSkills`, function (wrapped, ...args) {
        const value = wrapped(...args);
        project(this);
        // PF1 sorts class-skill rows by name. Removed registry entries can
        // still exist on NPCs or PCs using their original skill data.
        labelUnregisteredSkills(this);
        return value;
    }, "WRAPPER");
    libWrapper.register(MODULE, `${actor}.rollSkill`, roll, "MIXED");
    libWrapper.register(MODULE, `${actor}.getSkillInfo`, function (wrapped, id, options) {
        const model = activeModels.get(this);
        if (!model || !applies(this) || Object.hasOwn(model.groups, id)) return wrapped(id, options);
        const result = resolvedSkill(this, id);
        if (result.status === "ok") return wrapped(result.id, options);
        return { ...result, name: id, fullName: id, reviewRequired: true };
    }, "MIXED");
    libWrapper.register(MODULE, "pf1.actionUse.ActionUse.prototype.process", function (wrapped, ...args) {
        if (!actionReview(this)) return Promise.resolve();
        return wrapped(...args);
    }, "MIXED");
    libWrapper.register(MODULE, "pf1.components.ItemChange.prototype.getTargets", function (wrapped, actor) {
        if (activeModels.has(actor) && applies(actor) && legacyFormulaIds(this.formula).length) return [];
        return wrapped(actor);
    }, "MIXED");
}

Hooks.once("init", () => {
    game.settings.register(MODULE, SETTINGS.enabled, {
        name: "PC Skill Proficiency", hint: "Use proficiency tiers for leveled PCs.", scope: "world", config: true,
        type: Boolean, default: true, requiresReload: true
    });
    game.settings.register(MODULE, SETTINGS.mode, {
        name: "PC Skill Advancement", hint: "After changing modes, the GM must approve each existing allocation.",
        scope: "world", config: true, type: String, choices: { A: "Model A · Slots", B: "Model B · Points" },
        default: "A", requiresReload: true
    });
    for (const key of [SETTINGS.schema, SETTINGS.catalog]) game.settings.register(MODULE, key,
        { scope: "world", config: false, type: Number, default: 1 });
    game.settings.register(MODULE, SETTINGS.mapping, { scope: "world", config: false, type: Object, default: {} });

    supported = Number(game.release.generation) === 13 && game.system.id === "pf1" && game.system.version === "11.11" &&
        game.modules.get("lib-wrapper")?.active === true;
    if (!supported) return;
    try {
        registerWrappers();
    } catch (error) {
        supported = false;
        console.error("YMG Pathfinder | Skill proficiency integration failed", error);
    }
});

Hooks.once("ready", () => {
    if (!supported && game.user.isGM && game.settings.get(MODULE, SETTINGS.enabled)) {
        ui.notifications.warn("PC Skill Proficiency requires Foundry 13, PF1 11.11, and active libWrapper. Native skills are in use.");
    }
    const api = game.modules.get(MODULE).api ?? {};
    game.modules.get(MODULE).api = { ...api, skillProficiency: {
        roll: (actor, id, options) => actor.rollSkill(id, options),
        getRank,
        getUnlockRank,
        getTrainingBreakdown: actor => applies(actor) && actor.isOwner ? trainingBreakdown(buildModel(actor)) : null,
        preview: actor => {
            if (!game.user.isGM || !applies(actor)) throw new Error("Only the GM can preview a PC migration.");
            return preview(actor);
        },
        saveAllocation: save,
        recordReview
    } };
});

Hooks.on("preUpdateActor", actorUpdate);
Hooks.on("preUpdateActorDelta", (delta, changed, options, userId) => actorUpdate(delta.syntheticActor, changed, options, userId));
Hooks.on("renderActorSheet", renderSheet);
Hooks.on("updateActor", (actor, changed) => {
    if (!applies(actor)) return;
    if (foundry.utils.hasProperty(changed, protectedRoot)) actor.sheet?.render();
});

Hooks.on("pf1PreActorRollSkill", (actor, options, id) => {
    if (id !== "athletics" || !applies(actor)) return;
    const target = { climb: "skill.clm", swim: "skill.swm" }[options.task];
    if (!target) return;
    const mode = options.task;
    if (actor.system.attributes.speed[mode]?.total > 0) {
        options.parts.push(`8[${mode === "climb" ? "Climb" : "Swim"} speed]`);
    }
});
