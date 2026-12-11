export const FREE = ["athletics", "acr", "dip", "per", "sen"];
export const RETIRED = new Set(["apr", "esc", "spl"]);
export const MERGED = {
    athletics: ["clm", "swm"],
    arcana: ["kar", "kpl"],
    religion: ["kre"],
    nature: ["kna", "kge", "kdu"],
    folklore: ["khi"],
    society: ["klo", "kno", "ken"]
};
export const KNOWLEDGE = Object.keys(MERGED).filter(id => id !== "athletics");
export const BACKGROUND = { crf: "Craft", pro: "Profession", art: "Artistry", lor: "Lore", prf: "Perform" };
export const ADVENTURE = ["acr", "athletics", "arcana", "blf", "dev", "dip", "dis", "fly",
    "folklore", "han", "hea", "int", "lin", "nature", "per", "religion", "rid",
    "sen", "slt", "society", "ste", "sur", "umd"];
export const MODE_A_EXPERT = [4, 8, 12, 16, 20];
export const MODE_A_MASTER = [5, 10, 17];
export const BACKGROUND_UPGRADES = [5, 10];
export const BACKGROUND_PICKS = [5, 9, 13, 17];
export const FCB_COST = { Trained: 3, Expert: 3, Master: 5 };
const FCB_KEYS = Object.keys(FCB_COST);

function fcbChoices(state, tier) {
    return state.fcb?.[tier] ?? [];
}

export function fcbUsed(state) {
    return FCB_KEYS.reduce((total, tier) => total + FCB_COST[tier] * fcbChoices(state, tier).length, 0);
}

export function fcbPurchases(state, id) {
    return FCB_KEYS.filter(tier => fcbChoices(state, tier).includes(id));
}

export function setFcbPurchase(state, id, tier) {
    const bought = fcbChoices(state, tier);
    return { ...state, fcb: { ...state.fcb, [tier]: bought.includes(id) ? bought.filter(choice => choice !== id) : [...bought, id] } };
}

export const emptyAllocation = () => ({
    version: 1, catalogVersion: 1, revision: 0, mode: "A", ordinary: [], background: [],
    expert: [], master: [], backgroundExpert: [], backgroundMaster: [], specialties: [],
    adjustments: [], grandfathered: [], decisions: []
});

export function movePerformUpgrades(state) {
    const next = { ...state };
    for (const [adventuring, background] of [["expert", "backgroundExpert"], ["master", "backgroundMaster"]]) {
        if (!next[adventuring]?.includes("prf")) continue;
        next[adventuring] = next[adventuring].filter(id => id !== "prf");
        next[background] = [...new Set([...next[background], "prf"])];
    }
    return next;
}

export function effectiveRanks(level, tier) {
    return { Untrained: 0, Trained: Math.ceil(level / 2), Expert: Math.ceil(3 * level / 4), Master: level }[tier];
}

export function permanentIntelligence(baseScore, sources) {
    const highest = new Map();
    for (const source of sources) {
        if (!["enh", "inherent"].includes(source.type) || source.value <= 0) continue;
        if ((highest.get(source.type)?.value ?? 0) < source.value) highest.set(source.type, source);
    }
    const breakdown = sources.map(source => ({
        ...source, applied: source.value <= 0 || !["enh", "inherent"].includes(source.type) || highest.get(source.type) === source
    }));
    const score = breakdown.reduce((total, source) => total + (source.applied ? source.value : 0), baseScore);
    return { baseScore, score, modifier: Math.floor((score - 10) / 2), sources: breakdown };
}

export function ordinaryTrainingBudget(level, base, intelligence, adjustment = 0, human = false) {
    const classAndIntelligence = Math.max(1, base + intelligence);
    const levelChoices = Math.min(4, Math.floor(level / 5));
    const humanChoice = Number(human);
    const allowed = Math.max(0, classAndIntelligence + levelChoices + adjustment + humanChoice);
    return { classAndIntelligence, levelChoices, humanChoice, adjustment, allowed };
}

export function budgets(level, base, intelligence, adjustment = 0, human = false) {
    const unlocks = levels => levels.filter(unlock => unlock <= level).length;
    return {
        ordinary: ordinaryTrainingBudget(level, base, intelligence, adjustment, human).allowed,
        expert: unlocks(MODE_A_EXPERT),
        master: unlocks(MODE_A_MASTER),
        points: Math.ceil(level / 2),
        background: 2 + unlocks(BACKGROUND_PICKS)
    };
}

export function normalizeSkillId(id) {
    return id.replace(/\.subSkills\./, ".");
}

export function resolveId(id, catalog, mapping = {}) {
    if (typeof id !== "string") return { status: "unknown", id };
    id = normalizeSkillId(id);
    const canonical = mapping[id] ?? Object.keys(MERGED).find(key => MERGED[key].includes(id)) ?? id;
    if (RETIRED.has(id)) return { status: "unavailable", id };
    if (Object.hasOwn(catalog, canonical)) return { status: "ok", id: canonical, requested: id };
    return { status: "unknown", id };
}

export function validateAllocation(state, facts, catalog) {
    const errors = [];
    const { level, base, intelligence, human, skillFcb = 0 } = facts;
    const { ordinary, background, expert, master, backgroundExpert, backgroundMaster, specialties,
        adjustments, grandfathered, decisions, mode } = state;
    const [fcbTrained, fcbExpert, fcbMaster] = FCB_KEYS.map(tier => fcbChoices(state, tier));
    const choiceLists = [ordinary, background, expert, master, backgroundExpert, backgroundMaster,
        fcbTrained, fcbExpert, fcbMaster];
    if (state.version !== 1 || state.catalogVersion !== 1 ||
        ![...choiceLists, specialties, adjustments, grandfathered, decisions].every(Array.isArray)) {
        return { errors: ["The saved allocation has an unsupported format."] };
    }
    if (mode !== "A" && mode !== "B") errors.push("Choose a supported advancement model.");
    if (choiceLists.some(list => list.some(id => typeof id !== "string") || new Set(list).size !== list.length)) {
        errors.push("Each choice must be a distinct skill ID.");
    }
    if (adjustments.some(entry => !Number.isSafeInteger(entry?.amount) || !entry.reason?.trim?.())) {
        errors.push("Every budget adjustment needs a whole number and a reason.");
    }
    const adjustment = adjustments.reduce((total, entry) => total + (Number.isSafeInteger(entry?.amount) ? entry.amount : 0), 0);
    const limit = budgets(level, base, intelligence, adjustment, human);
    const baseTraining = new Set([...FREE, ...ordinary, ...background]);
    const trained = new Set([...baseTraining, ...fcbTrained]);
    const bad = (list, eligible) => list.some(id => !Object.hasOwn(catalog, id) || !eligible(catalog[id], id));

    if (bad(ordinary, (_, id) => !FREE.includes(id) && !background.includes(id))) {
        errors.push("Ordinary training must select eligible skills outside the free and background picks.");
    }
    if (bad(background, skill => skill.background) || background.length > limit.background) {
        errors.push("Background picks exceed the available training choices or include an ineligible skill.");
    }
    if (ordinary.length > limit.ordinary) errors.push("Ordinary training exceeds the available choices.");
    if (bad([...expert, ...master], (skill, id) => trained.has(id) && !skill.background) ||
        expert.some(id => master.includes(id))) {
        errors.push("Assign adventuring upgrades to distinct trained adventuring skills.");
    }
    if (mode === "A" && (expert.length > limit.expert || master.length > limit.master)) {
        errors.push("Adventuring upgrades exceed the available slots.");
    }
    if (mode === "B" && (expert.length + 3 * master.length > limit.points ||
        (expert.length && level < 4) || (master.length && level < 5))) {
        errors.push("Adventuring upgrades exceed the point budget or unlock level.");
    }
    const backgroundLimit = backgroundUpgradeLimits(level, backgroundMaster.length);
    if (bad([...backgroundExpert, ...backgroundMaster], (skill, id) => skill.background && trained.has(id)) ||
        backgroundExpert.some(id => backgroundMaster.includes(id)) ||
        backgroundMaster.length > backgroundLimit.master || backgroundExpert.length > backgroundLimit.expert) {
        errors.push("Background upgrades exceed the available slots or include an ineligible skill.");
    }
    const experts = new Set([...expert, ...backgroundExpert]);
    const masters = new Set([...master, ...backgroundMaster]);
    if (bad(fcbTrained, (_, id) => !baseTraining.has(id)) ||
        bad(fcbExpert, (_, id) => trained.has(id) && !experts.has(id) && !masters.has(id)) ||
        bad(fcbMaster, (_, id) => !masters.has(id) && (experts.has(id) || fcbExpert.includes(id)))) {
        errors.push("A skill FCB purchase duplicates a tier or lacks its prerequisite.");
    }
    if (fcbUsed(state) > skillFcb) errors.push("Skill FCB purchases exceed the points assigned in favored classes.");
    return { errors, limit, training: ordinaryTrainingBudget(level, base, intelligence, adjustment, human) };
}

export function backgroundUpgradeLimits(level, masterUsed) {
    const [expertLevel, advancedLevel] = BACKGROUND_UPGRADES;
    return {
        expert: level >= advancedLevel ? (masterUsed ? 0 : 2) : Number(level >= expertLevel),
        master: Number(level >= advancedLevel)
    };
}

export function setSkillTier(state, skill, tier, limit) {
    const { id, background } = skill;
    const next = { ...state };
    const expertKey = background ? "backgroundExpert" : "expert";
    const masterKey = background ? "backgroundMaster" : "master";
    next[expertKey] = state[expertKey].filter(choice => choice !== id);
    next[masterKey] = state[masterKey].filter(choice => choice !== id);
    const retained = tier === "Untrained" ? [] : ["Trained"];
    const refund = fcbPurchases(state, id).filter(bought => !retained.includes(bought));
    if (refund.length) {
        next.fcb = { ...state.fcb };
        for (const bought of refund) next.fcb[bought] = fcbChoices(state, bought).filter(choice => choice !== id);
    }
    if (tier === "Untrained" && !FREE.includes(id)) {
        next.ordinary = state.ordinary.filter(choice => choice !== id);
        next.background = state.background.filter(choice => choice !== id);
    } else if (tier !== "Untrained" && skillTier(id, state) === "Untrained") {
        const source = background && state.background.length < limit.background ? "background" : "ordinary";
        next[source] = [...state[source], id];
    }
    if (tier === "Expert") next[expertKey].push(id);
    if (tier === "Master") next[masterKey].push(id);
    return next;
}

export function skillTier(id, state, valid = true) {
    if (valid) {
        if ([...state.master, ...state.backgroundMaster].includes(id) || fcbChoices(state, "Master").includes(id)) return "Master";
        if ([...state.expert, ...state.backgroundExpert].includes(id) || fcbChoices(state, "Expert").includes(id)) return "Expert";
        if ([...state.ordinary, ...state.background].includes(id) || fcbChoices(state, "Trained").includes(id)) return "Trained";
    }
    return FREE.includes(id) ? "Trained" : "Untrained";
}

export function legacyFormulaIds(formula) {
    if (typeof formula !== "string") return [];
    return [...new Set(Array.from(formula.matchAll(/@skills\.([\w-]+)/g), match => match[1])
        .filter(id => RETIRED.has(id) || id.startsWith("cs_") || Object.values(MERGED).flat().includes(id)))];
}
