(() => {
    const MODULE = "ymg-pathfinder";
    const HISTORY = "eldritch-dissonance";
    const OVERRIDE = "eldritch-dissonance_override";
    const BYPASS = "bypassEldritchDissonance";
    const historyPath = `flags.${MODULE}.${HISTORY}`;

    // Each owned actor has its own spell-point pools and history. A synthetic
    // token's UUID keeps its casts separate from its base actor.
    const activeCasts = new Map();
    const actionCasts = new WeakMap();
    const payments = new Map();
    const castQuotes = new WeakMap();
    const bypassDialogs = new WeakMap();

    function usesDissonance(spell) {
        return spell?.type === "spell" && spell.actor && spell.useSpellPoints() &&
            !spell.system.atWill && Number.isFinite(spell.spellLevel);
    }

    function castCount(spell) {
        const count = spell.actor.getFlag(MODULE, HISTORY)?.[spell.id];
        return Number.isSafeInteger(count) && count > 0 ? count : 0;
    }

    function overridesDissonance(spell) {
        return spell.getFlag(MODULE, OVERRIDE) === true;
    }

    function spellCost(spell, bypass = false) {
        const level = spell.spellLevel;
        if (level <= 0) return 0;
        const base = level + 1;
        if (bypass || overridesDissonance(spell)) return base;
        const repeatCost = spell.spellbook.spellPreparationMode === "prepared" ? level : 1;
        return base + repeatCost * castCount(spell);
    }

    function countUpdate(spell) {
        return { [`${historyPath}.${spell.id}`]: castCount(spell) + 1 };
    }

    function settle(actor, work) {
        const key = `${MODULE}:spellpoints:${game.world.id}:${actor.uuid}`;
        const locks = globalThis.navigator?.locks;
        if (locks) return locks.request(key, work);
        const previous = payments.get(key) ?? Promise.resolve();
        const pending = previous.then(work, work);
        payments.set(key, pending);
        const clear = () => { if (payments.get(key) === pending) payments.delete(key); };
        pending.then(clear, clear);
        return pending;
    }

    function castKey(spell) {
        return `${spell.actor.uuid}:${spell.id}`;
    }

    function tracksCast(spell) {
        return usesDissonance(spell) && spell.spellLevel > 0 && spell.actor.isOwner;
    }

    async function trackCast(spell, cast, use) {
        const key = castKey(spell);
        const casts = activeCasts.get(key) ?? new Set();
        activeCasts.set(key, casts);
        casts.add(cast);
        try {
            const result = await use();
            // PF1 skips addCharges for action-based casts with an explicit zero cost.
            if (cast.completed && !cast.claimed && !overridesDissonance(spell)) {
                await settle(spell.actor, () => spell.actor.update(countUpdate(spell)));
            }
            return result;
        } finally {
            casts.delete(cast);
            if (casts.size === 0) activeCasts.delete(key);
        }
    }

    function processSpellAction(wrapped, ...args) {
        if (!tracksCast(this.item)) return wrapped(...args);
        const cast = { use: this };
        actionCasts.set(this, cast);
        return trackCast(this.item, cast, () => wrapped(...args));
    }

    function useActionlessSpell(wrapped, options, ...args) {
        if (!tracksCast(this) || this.hasAction) return wrapped(options, ...args);
        const bypass = options?.options?.[BYPASS] === true;
        const explicit = options?.cost != null;
        const base = spellCost(this, bypass);
        const cast = { bypass, explicit, base, total: options?.cost ?? base };
        return trackCast(this, cast, () => wrapped({ ...options, cost: cast.total }, ...args));
    }

    function paySpellCharges(wrapped, value, ...args) {
        if (!tracksCast(this)) return wrapped(value, ...args);
        const casts = Array.from(activeCasts.get(castKey(this)) ?? []);
        // PF1 sets totalChargeCost immediately before invoking addCharges,
        // after dialog and script cancellation points.
        const cast = casts.find(entry => !entry.claimed && entry.use?.shared.totalChargeCost === -value) ??
            casts.find(entry => !entry.claimed && !entry.use && entry.total === -value);
        if (!cast) return wrapped(value, ...args);
        cast.claimed = true;
        return settle(this.actor, async () => {
            const shared = cast.use?.shared;
            const quote = shared ? castQuotes.get(shared.rollData) : cast;
            const charge = shared?.action;
            const perAttack = charge?.uses?.perAttack ?? charge?.data?.uses?.perAttack;
            const count = perAttack ? shared.attacks.length : 1;
            const difference = quote && !quote.explicit ? spellCost(this, quote.bypass) - quote.base : 0;
            const cost = -value + difference * count;
            const available = this.charges;
            if (cost > available) {
                ui.notifications.warn(`Not enough spell points to cast ${this.name}. Required: ${cost} SP, available: ${available} SP.`);
                throw new Error(`Not enough spell points to cast ${this.name}.`);
            }
            const countThisCast = !overridesDissonance(this);
            const book = this.system.spellbook || "primary";
            const changes = {};
            if (cost) changes[`system.attributes.spells.spellbooks.${book}.spellPoints.value`] = available - cost;
            if (countThisCast) Object.assign(changes, countUpdate(this));
            if (Object.keys(changes).length && !await this.actor.update(changes)) {
                throw new Error(`Could not spend spell points for ${this.name}.`);
            }
            if (shared && difference) {
                shared.totalChargeCost = cost;
                shared.rollData.chargeCost += difference;
                if (perAttack) for (const attack of shared.attacks) attack.chargeCost += difference;
            }
            return this;
        });
    }

    function renderCost(app, html) {
        const use = app.actionUse;
        const spell = use?.item;
        if (!usesDissonance(spell)) return;

        const root = html?.querySelector ? html : html?.[0];
        const form = root?.matches("form") ? root : root?.querySelector("form");
        const submit = form?.querySelector('button[name="attack_full"]');
        if (!submit || form.querySelector(".ymg-spell-cost")) return;

        const group = document.createElement("div");
        group.className = "form-group ymg-spell-cost";
        const label = document.createElement("label");
        label.textContent = "Spell point cost";
        const fields = document.createElement("div");
        fields.className = "form-fields";
        const amount = document.createElement("output");
        amount.setAttribute("aria-live", "polite");
        fields.append(amount);
        group.append(label, fields);

        const explicitCost = use.shared.cost;
        let bypass = bypassDialogs.get(app) ?? use.shared.useOptions?.[BYPASS] === true;
        const updateCost = () => { amount.textContent = `${explicitCost ?? spellCost(spell, bypass)} SP`; };
        if (explicitCost == null && spell.spellLevel > 0 && castCount(spell) && !overridesDissonance(spell)) {
            const option = document.createElement("label");
            const checkbox = document.createElement("input");
            checkbox.type = "checkbox";
            checkbox.name = BYPASS;
            checkbox.checked = bypass;
            checkbox.addEventListener("change", () => {
                bypass = checkbox.checked;
                bypassDialogs.set(app, bypass);
                updateCost();
            });
            option.append(checkbox, " Bypass dissonance for this cast");
            fields.append(option);
        }
        updateCost();
        (submit.closest(".form-group") ?? submit).before(group);
        app.setPosition({ height: "auto" });
    }

    function renderSpellOverride(app, html) {
        const spell = app.document ?? app.item;
        if (spell?.type !== "spell") return;
        const root = html?.querySelector ? html : html?.[0];
        const details = root?.querySelector('.tab[data-tab="details"]');
        if (!details || details.querySelector(".ymg-dissonance-override")) return;

        const group = document.createElement("div");
        group.className = "form-group ymg-dissonance-override";
        const label = document.createElement("label");
        const checkbox = document.createElement("input");
        checkbox.type = "checkbox";
        checkbox.name = `flags.${MODULE}.${OVERRIDE}`;
        checkbox.checked = overridesDissonance(spell);
        checkbox.disabled = !spell.isOwner || app.isEditable === false;
        label.append(checkbox, " Ignore Eldritch Dissonance");
        group.append(label);
        details.append(group);
    }

    function renderSpellResets(app, html) {
        const actor = app.actor ?? app.document;
        if (!actor?.isOwner || app.isEditable === false || !actor.getFlag(MODULE, HISTORY)) return;

        const root = html?.querySelector ? html : html?.[0];
        for (const row of root?.querySelectorAll('[data-type="spell"] [data-item-id]') ?? []) {
            const spell = actor.items.get(row.dataset.itemId);
            const itemName = row.querySelector(".item-name");
            if (!itemName || !usesDissonance(spell) || !castCount(spell) || row.querySelector(".ymg-dissonance-reset")) continue;
            const reset = document.createElement("button");
            reset.className = "ymg-dissonance-reset";
            reset.type = "button";
            reset.textContent = "Reset Dissonance";
            reset.title = `Reset dissonance for ${spell.name}`;
            reset.addEventListener("click", async event => {
                event.preventDefault();
                event.stopPropagation();
                try {
                    await settle(actor, async () => {
                        await actor.update({ [`${historyPath}.-=${spell.id}`]: null });
                        app.render();
                    });
                } catch (error) {
                    ui.notifications.error(`Could not reset dissonance for ${spell.name}.`);
                    console.error(error);
                }
            });
            itemName.append(reset);
        }
    }

    Hooks.once("init", () => {
        if (game.system.id !== "pf1" || !game.modules.get("lib-wrapper")?.active) return;
        const action = "pf1.components.ItemAction.prototype";
        const actionUse = "pf1.actionUse.ActionUse.prototype";
        const spell = "pf1.documents.item.ItemSpellPF.prototype";
        const returnsRoll = typeof pf1.components.ItemAction.prototype.getChargeCostSync === "function";

        libWrapper.register(MODULE, "pf1.documents.item.ItemPF.prototype.use", useActionlessSpell, "MIXED");
        libWrapper.register(MODULE, `${actionUse}.process`, processSpellAction, "WRAPPER");
        libWrapper.register(MODULE, "pf1.documents.actor.ActorPF.prototype.performRest", function (wrapped, options, ...args) {
            if (options?.restoreDailyUses === false) return wrapped(options, ...args);
            return settle(this, () => wrapped(options, ...args));
        }, "WRAPPER");
        libWrapper.register(MODULE, `${spell}.addCharges`, paySpellCharges, "MIXED");
        libWrapper.register(MODULE, `${spell}.getDefaultChargeCost`, function (wrapped, ...args) {
            if (!usesDissonance(this)) return wrapped(...args);
            return spellCost(this);
        }, "MIXED");

        libWrapper.register(MODULE, `${action}.getChargeCost`, function (wrapped, options = {}, ...args) {
            if (!usesDissonance(this.item)) return wrapped(options, ...args);
            const quote = options.rollData && castQuotes.get(options.rollData);
            const cost = quote?.base ?? spellCost(this.item);
            if (!returnsRoll) return cost;
            return pf1.dice.RollPF.safeRoll(String(cost));
        }, "MIXED");

        if (returnsRoll) {
            libWrapper.register(MODULE, `${action}.getChargeCostSync`, function (wrapped, ...args) {
                if (!usesDissonance(this.item)) return wrapped(...args);
                // Native readiness checks should still offer the dialog if a
                // caster can afford the base cost by choosing the bypass.
                return pf1.dice.RollPF.safeRollSync(String(spellCost(this.item, true)));
            }, "MIXED");
        }

        libWrapper.register(MODULE, `${actionUse}.prepareChargeCost`, function (wrapped, ...args) {
            if (usesDissonance(this.item) && this.shared.rollData) {
                const bypass = (this.formData?.[BYPASS] ?? this.shared.useOptions?.[BYPASS]) === true;
                castQuotes.set(this.shared.rollData, {
                    bypass, base: spellCost(this.item, bypass), explicit: this.shared.cost != null
                });
            }
            return wrapped(...args);
        }, "WRAPPER");

        Hooks.on("pf1PostActionUse", use => {
            const cast = actionCasts.get(use);
            if (cast) cast.completed = true;
        });
        Hooks.on("pf1PreActorRest", (actor, options, updates) => {
            if (!options.restoreDailyUses || !actor.getFlag(MODULE, HISTORY)) return;
            foundry.utils.setProperty(updates, `flags.${MODULE}.-=${HISTORY}`, null);
        });
        Hooks.on("renderAttackDialog", renderCost);
        Hooks.on("renderItemSheet", renderSpellOverride);
        Hooks.on("renderActorSheet", renderSpellResets);
    });
})();
