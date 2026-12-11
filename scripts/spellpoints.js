(() => {
    const MODULE = "ymg-pathfinder";
    const HISTORY = "eldritch-dissonance";
    const OVERRIDE = "eldritch-dissonance_override";
    const BYPASS = "bypassEldritchDissonance";
    const historyPath = `flags.${MODULE}.${HISTORY}`;

    // Each owned actor has its own spell-point pools and history. A synthetic
    // token's UUID keeps its casts separate from its base actor.
    const activeCasts = new Map();
    const bypassRolls = new WeakSet();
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

    function withActorLock(actor, work) {
        const locks = globalThis.navigator?.locks;
        if (!locks) return work();
        const key = `${MODULE}:spellpoints:${game.world.id}:${actor.uuid}`;
        return locks.request(key, { ifAvailable: true }, lock => {
            if (lock) return work();
            ui.notifications.warn(`${actor.name} is already resolving a spell-point cast.`);
        });
    }

    async function useSpell(wrapped, options, ...args) {
        if (!usesDissonance(this) || this.spellLevel <= 0 || !this.actor.isOwner) {
            return wrapped(options, ...args);
        }

        const actor = this.actor;
        if (activeCasts.has(actor.uuid)) {
            ui.notifications.warn(`${actor.name} is already resolving a spell-point cast.`);
            return;
        }

        return withActorLock(actor, async () => {
            const cast = {
                spell: this,
                bypass: options?.options?.[BYPASS] === true,
                count: !overridesDissonance(this),
                actionless: !this.hasAction,
                paid: false,
                completed: false,
            };
            activeCasts.set(actor.uuid, cast);
            try {
                const result = await wrapped(options, ...args);
                // A cast can complete without calling addCharges, for example
                // when a macro explicitly sets the cost to zero.
                if (cast.count && !cast.paid && (cast.completed || (cast.actionless && result && !result.reject))) {
                    await actor.update(countUpdate(this));
                }
                return result;
            } finally {
                activeCasts.delete(actor.uuid);
            }
        });
    }

    async function paySpellCharges(wrapped, value, ...args) {
        const cast = activeCasts.get(this.actor?.uuid);
        // PF1 sets totalChargeCost immediately before calling addCharges.
        // Earlier script calls and manual pool changes use the native method.
        const total = cast?.actionUse?.shared.totalChargeCost;
        if (!cast || cast.spell !== this || cast.paid || !Number.isFinite(total) || !total || value !== -total) {
            return wrapped(value, ...args);
        }

        const available = this.charges;
        if (value < 0 && available < -value) {
            throw new Error(`Not enough spell points to cast ${this.name}.`);
        }
        const book = this.system.spellbook || "primary";
        const changes = { [`system.attributes.spells.spellbooks.${book}.spellPoints.value`]: available + value };
        if (cast.count) Object.assign(changes, countUpdate(this));
        const updated = await this.actor.update(changes);
        if (!updated) throw new Error(`Could not spend spell points for ${this.name}.`);
        cast.paid = true;
        return this;
    }

    function actionCast(use) {
        const cast = activeCasts.get(use.actor?.uuid);
        return cast?.spell === use.item ? cast : undefined;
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
                if (activeCasts.has(actor.uuid)) {
                    ui.notifications.warn(`${actor.name} is already resolving a spell-point cast.`);
                    return;
                }
                try {
                    await withActorLock(actor, async () => {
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

        libWrapper.register(MODULE, "pf1.documents.item.ItemPF.prototype.use", useSpell, "MIXED");
        libWrapper.register(MODULE, `${spell}.addCharges`, paySpellCharges, "MIXED");
        libWrapper.register(MODULE, `${spell}.getDefaultChargeCost`, function (wrapped, ...args) {
            if (!usesDissonance(this)) return wrapped(...args);
            return spellCost(this, activeCasts.get(this.actor.uuid)?.bypass);
        }, "MIXED");

        libWrapper.register(MODULE, `${action}.getChargeCost`, function (wrapped, options = {}, ...args) {
            if (!usesDissonance(this.item)) return wrapped(options, ...args);
            const cost = spellCost(this.item, options.rollData && bypassRolls.has(options.rollData));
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
            const bypass = this.formData?.[BYPASS] ?? this.shared.useOptions?.[BYPASS];
            if (bypass === true && this.shared.rollData) bypassRolls.add(this.shared.rollData);
            return wrapped(...args);
        }, "WRAPPER");

        Hooks.on("pf1CreateActionUse", use => {
            const cast = actionCast(use);
            if (cast) cast.actionUse = use;
        });
        Hooks.on("pf1PostActionUse", use => {
            const cast = actionCast(use);
            if (cast) cast.completed = true;
        });
        Hooks.on("pf1PreActorRest", (actor, options, updates) => {
            if (!options.restoreDailyUses || !actor.getFlag(MODULE, HISTORY)) return;
            if (activeCasts.has(actor.uuid)) {
                ui.notifications.warn(`${actor.name} is already resolving a spell-point cast.`);
                return false;
            }
            foundry.utils.setProperty(updates, `flags.${MODULE}.-=${HISTORY}`, null);
        });
        Hooks.on("renderAttackDialog", renderCost);
        Hooks.on("renderItemSheet", renderSpellOverride);
        Hooks.on("renderActorSheet", renderSpellResets);
    });
})();
