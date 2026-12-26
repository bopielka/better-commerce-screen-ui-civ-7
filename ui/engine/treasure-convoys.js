/**
 * Treasure Convoys that sail home and unload themselves. Switch in ./treasure-return-setting.js.
 *
 * The errand: sail towards the nearest homeland settlement, stop at the FIRST tile of our own
 * territory, unload there.
 *
 * ⚠️ The stop is a step of its own because a convoy is a NAVAL unit. Unloading is legal anywhere
 * inside our borders, but the only plots of a settlement a ship can be SENT to are its water and
 * its centre - so a convoy left to finish its course sails past owned water for several more
 * turns. See `stopJourney`.
 *
 * Same shape as ./merchant-orders.js: UNLOAD first and only sail when refused, store nothing
 * (every loaded convoy has the same errand), leave the unit alone once it has no cargo.
 *
 * ⚠️ THE ATTEMPT CAP IS NOT TIDINESS - WITHOUT IT THE GAME FREEZES. Same trap as merchant-orders:
 * the engine answers a move it cannot honour with `UnitOperationsCleared`, which is what this
 * module listens for, so the convoy is woken by its own refusal and the cascade never ends.
 *
 * ⚠️ NO COMMAND ONCE THE TURN IS ENDED - see ./turn.js. A convoy the end-turn automation brings
 * home is unloaded when the next turn begins.
 *
 * ⚠️ An unload is ANNOUNCED on `window`, not drawn here: the toast lives in screen/, which engine
 * may not import. `screen/treasure-toast.js` listens.
 */
/*
 * ⚠️ IMPORTED, not global. `Game`, `Players`, `GameplayMap` and friends ARE global here and
 * `PlotCoord` looks like it belongs to that set - it does not, it is a plain ES module export.
 * Taking it for a global threw `ReferenceError` inside `homeTargets`, where the catch turned it
 * into an empty destination list: every convoy silently had nowhere to go.
 */
import { PlotCoord } from '/core/ui/utilities/utilities-plotcoord.js';

import { isTreasureAutoReturnEnabled } from './treasure-return-setting.js';
import { unitKey } from './merchant.js';
import { onEngineEvent, onLocalPlayerEvent } from './events.js';
import { currentTurn, isLocalTurnOpen } from './turn.js';
import { log, warn } from '../support/diagnostics.js';
import { registerMemoryGauges } from '../support/memory-probe.js';

/** See the ⚠️ at the top of the file. This number is the difference between a working
 *  mod and a hung game. */
const ATTEMPTS_PER_TURN = 3;

/** Long enough for a queued request to have landed, short enough to feel immediate. */
const PROCESS_DELAY_MS = 160;

/** These only ever ask "can it unload now?" - see `processConvoys`. */
const UNLOAD_EVENTS = ['UnitMoved', 'UnitMoveComplete'];

/**
 * Sailing is only re-issued on these.
 *
 * ⚠️ `UnitAddedToMap` IS one of them, and it is the only event outside the turn beginning that
 * may set a convoy moving. The rule everywhere else is "do not fight the player" - a pass that
 * re-issued movement whenever a unit stopped would drag a convoy back the instant it was steered
 * elsewhere. A convoy that has just appeared has no such intent to override.
 */
const SAIL_EVENTS = ['LocalPlayerTurnBegin', 'UnitAddedToMap'];

/** The one entry above that names no unit, and is therefore subscribed unfiltered. */
const TURN_BEGIN_EVENT = 'LocalPlayerTurnBegin';

/** The game's own "Unload Cargo" command. Named DISBAND because that is what it does. */
const UNLOAD_COMMAND = 'UNITCOMMAND_DISBAND';

/** The game's own "cancel the queued order"; see `stopJourney`. */
const CANCEL_COMMAND = 'UNITCOMMAND_CANCEL';

/** What `screen/treasure-toast.js` listens for; the detail carries `{ gdp, gold }`. */
export const TreasureConvoyUnloadedEventName = 'najane-commerce-treasure-convoy-unloaded';

// ⚠️ A position the command ignores: unloading happens where the unit stands.
function unloadArgs() {
    return { X: -9999, Y: -9999, UnitAbilityType: -1 };
}

/**
 * What a convoy is carrying, or 0 for a unit that is not one.
 * ⚠️ How the GAME identifies a treasure fleet (`unit-flags.js` draws the number from this call).
 * Matching the type name is worse: UNIT_TREASURE_FLEET is not the only one.
 */
function cargoAmount(unit) {
    try {
        if (!unit?.getAssociatedDisbandCityId?.()) {
            return 0;
        }
        const amount = Number(unit.getDisbandBaseAmount?.());
        return Number.isFinite(amount) ? amount : 0;
    } catch (error) {
        return 0;
    }
}

function isTreasureConvoy(unit) {
    return Boolean(unit) && unit.owner === GameContext.localPlayerID && cargoAmount(unit) > 0;
}

/**
 * Unit ids this mod has already established are NOT convoys.
 *
 * ⚠️ `UnitMoved` is raised once per TILE per unit, so every step the player's army takes cost a
 * `Units.get` and the two calls behind `isTreasureConvoy` to conclude that a scout is not a
 * treasure fleet. This is the cheapest possible answer to that, and the ONLY thing it remembers
 * is "no": a convoy that unloads merely stops being worth skipping, while a "yes" cached against
 * a recycled id would strand a real convoy.
 *
 * ⚠️ Emptied whenever a unit appears or leaves, because that is when an id can come to mean a
 * different unit - and when another game is loaded, which recycles every id at once.
 */
const notAConvoy = new Set();

function couldBeConvoy(unitID) {
    return !notAConvoy.has(String(unitID?.id ?? unitID));
}

function rememberNotAConvoy(unitID) {
    notAConvoy.add(String(unitID?.id ?? unitID));
}

/** Every loaded convoy of ours. An empty list on failure; nothing here needs to tell the
 *  two apart, because nothing here is stored to be pruned. */
function localConvoys() {
    try {
        return (Players.get(GameContext.localPlayerID)?.Units?.getUnits?.() ?? [])
            .filter(isTreasureConvoy);
    } catch (error) {
        warn(`could not read the treasure convoys: ${error}`);
        return [];
    }
}

function canUnload(unit) {
    try {
        return Game.UnitCommands?.canStart(unit.id, UNLOAD_COMMAND, unloadArgs(), false)?.Success === true;
    } catch (error) {
        return false;
    }
}

/**
 * What this convoy pays out on arrival.
 *
 * ⚠️ Both figures come from the ORIGIN SETTLEMENT, not from the unit: `getProducedTreasureFleetGold`
 * and `getProducedTreasureFleetGDP` are the same pair screen/treasure-tab.js prints on the card, so
 * the toast cannot disagree with the tab. `getDisbandVictoryPoints` is the fallback for a convoy
 * whose origin has since been conquered; there is none for the gold, which then reads 0.
 */
function convoyWorth(unit) {
    let gdp = 0;
    let gold = 0;
    try {
        const resources = Cities.get(unit.getAssociatedDisbandCityId())?.Resources;
        gdp = Number(resources?.getProducedTreasureFleetGDP?.()) || 0;
        gold = Number(resources?.getProducedTreasureFleetGold?.()) || 0;
    } catch (error) {
        warn(`could not read what a treasure convoy is worth: ${error}`);
    }
    if (!gdp) {
        try {
            gdp = Number(unit.getDisbandVictoryPoints?.()) || 0;
        } catch (error) {
            gdp = 0;
        }
    }
    return { gdp, gold };
}

/** ⚠️ `window.dispatchEvent` from engine/, the same deliberate exception ./stored-setting.js
 *  records: what draws this is a screen module, which engine may not import. */
function announceUnload({ gdp, gold }) {
    try {
        window.dispatchEvent(
            new CustomEvent(TreasureConvoyUnloadedEventName, { detail: { gdp, gold } }),
        );
    } catch (error) {
        warn(`could not announce a treasure convoy unloading: ${error}`);
    }
}

function unload(unit) {
    if (!canUnload(unit)) {
        return false;
    }
    // ⚠️ Read BEFORE the request: the command removes the unit, and with it the only route to
    // the settlement that produced it.
    const worth = convoyWorth(unit);
    try {
        Game.UnitCommands.sendRequest(unit.id, UNLOAD_COMMAND, unloadArgs());
    } catch (error) {
        warn(`unloading a treasure convoy failed: ${error}`);
        return false;
    }
    announceUnload(worth);
    return true;
}

/** Whether a plot is in our own homeland rather than the distant lands. */
function isHomeland(player, location) {
    if (!location || !PlotCoord.isValid(location)) {
        return false;
    }
    try {
        return player?.isDistantLands?.(location) !== true;
    } catch (error) {
        return true;
    }
}

/** Whether the convoy is standing somewhere unloading is legal. */
function standsWhereItCanUnload(player, unit) {
    const at = unit?.location;
    if (!at || !PlotCoord.isValid(at) || !isHomeland(player, at)) {
        return false;
    }
    try {
        return GameplayMap.getOwner(at.x, at.y) === GameContext.localPlayerID;
    } catch (error) {
        return false;
    }
}

/** Drops a queued journey, so the convoy stops instead of sailing past owned water. */
function stopJourney(unit) {
    try {
        if (!Units.getQueuedOperationDestination?.(unit.id)) {
            return false;
        }
        const args = { X: -9999, Y: -9999 };
        if (Game.UnitCommands.canStart(unit.id, CANCEL_COMMAND, args, false)?.Success !== true) {
            return false;
        }
        Game.UnitCommands.sendRequest(unit.id, CANCEL_COMMAND, args);
        return true;
    } catch (error) {
        warn(`could not stop a treasure convoy that had reached the homeland: ${error}`);
        return false;
    }
}

function plotDistance(from, to) {
    try {
        return GameplayMap.getPlotDistance(from.x, from.y, to.x, to.y);
    } catch (error) {
        return Math.abs(from.x - to.x) + Math.abs(from.y - to.y);
    }
}

/**
 * How many destinations one attempt may put through the pathfinder.
 *
 * ⚠️ A PERFORMANCE FIX, and the same one `MAX_PATH_PROBES` in merchant.js records.
 * `canStart(MOVE_TO)` is a full pathfinder query, and this used to run one for EVERY plot every
 * homeland settlement owns - four to eight hundred on a developed empire - three times a turn per
 * convoy, all synchronous at `LocalPlayerTurnBegin`.
 *
 * ⚠️ And the FAILING case is the expensive one: a search that succeeds stops at the target, one
 * that fails must exhaust everything the unit can reach first. A blockaded convoy paid the worst
 * possible query hundreds of times over. Nearest-first is what makes the cap safe rather than
 * merely cheap - the plots probed first are the ones on the convoy's own side.
 */
const MAX_MOVE_PROBES = 12;

/** ⚠️ `GameInfo.Units.lookup` is a DATABASE call, and this is asked per convoy per pass. */
const seaDomainByType = new Map();

function travelsBySea(unit) {
    const type = unit?.type;
    const cached = seaDomainByType.get(type);
    if (cached !== undefined) {
        return cached;
    }
    let sea = false;
    try {
        sea = GameInfo.Units.lookup(type)?.Domain === 'DOMAIN_SEA';
    } catch (error) {
        sea = false;
    }
    seaDomainByType.set(type, sea);
    return sea;
}

function isWaterPlot(location) {
    try {
        return GameplayMap.isWater(location.x, location.y) === true;
    } catch (error) {
        return false;
    }
}

/**
 * Everywhere a convoy could unload, unsorted and shared.
 *
 * ⚠️ Built once per PASS, not once per convoy: the list is the same for all of them and only the
 * ordering below is per unit. It walks every settlement and every plot each owns, and is dropped
 * when the pass ends.
 */
let homeDestinations = null;

function forgetHomeDestinations() {
    homeDestinations = null;
}

function buildHomeDestinations() {
    const player = Players.get(GameContext.localPlayerID);
    const locations = new Map();

    try {
        for (const city of player?.Cities?.getCities?.() ?? []) {
            if (city.owner !== GameContext.localPlayerID || city.isDistantLands === true) {
                continue;
            }
            if (!isHomeland(player, city.location)) {
                continue;
            }
            const add = (location, isCentre) => {
                if (location && PlotCoord.isValid(location) && isHomeland(player, location)) {
                    locations.set(`${location.x},${location.y}`, {
                        x: location.x,
                        y: location.y,
                        // Filled by `isSeaTarget` on first use: only a sea-going convoy asks.
                        water: undefined,
                        centre: isCentre,
                    });
                }
            };
            add(city.location, true);
            for (const plotIndex of city.getPurchasedPlots?.() ?? []) {
                add(GameplayMap.getLocationFromIndex(plotIndex), false);
            }
        }
    } catch (error) {
        warn(`could not find a homeland settlement for a treasure convoy: ${error}`);
    }

    return Array.from(locations.values());
}

/** A plot a ship can be sent to: the centre, or water. Asked once per plot per pass. */
function isSeaTarget(entry) {
    if (entry.centre) {
        return true;
    }
    if (entry.water === undefined) {
        entry.water = isWaterPlot(entry);
    }
    return entry.water;
}

/**
 * Where THIS convoy could be sent: the `MAX_MOVE_PROBES` nearest, nearest first.
 *
 * ⚠️ Picked, not sorted. `sailHome` never probes past that many, and sorting the whole list asked
 * the engine for two distances per COMPARISON - by count, about fifteen thousand calls per convoy
 * for eight hundred plots. Here it is one per plot, and equal distances keep list order, exactly
 * as the stable sort did.
 */
function homeTargets(unit) {
    homeDestinations ??= buildHomeDestinations();
    /*
     * ⚠️ A convoy is a NAVAL unit, and the only plots of a settlement a ship can be SENT to are
     * its water and its centre - the same fact the header records. Every other owned plot is a
     * pathfinder query that was always going to fail, and failure is the expensive answer.
     */
    const bySea = travelsBySea(unit);
    const from = unit.location;
    const nearest = [];
    for (const entry of homeDestinations) {
        if (bySea && !isSeaTarget(entry)) {
            continue;
        }
        const distance = plotDistance(from, entry);
        if (nearest.length === MAX_MOVE_PROBES && distance >= nearest[nearest.length - 1].distance) {
            continue;
        }
        let index = nearest.length;
        while (index > 0 && nearest[index - 1].distance > distance) {
            index--;
        }
        nearest.splice(index, 0, { entry, distance });
        if (nearest.length > MAX_MOVE_PROBES) {
            nearest.pop();
        }
    }
    return nearest.map((candidate) => candidate.entry);
}

function moveArgs(location) {
    return {
        X: location.x,
        Y: location.y,
        // Home is ours and its surroundings need not all be explored; without this the
        // order is refused when they are not. Same reasoning as moveMerchant in merchant.js.
        Modifiers: UnitOperationMoveModifiers.MOVE_IGNORE_UNEXPLORED_DESTINATION,
    };
}

/**
 * unit key -> `{ turn, count }`.
 * ⚠️ Pruned of other turns at every pass and emptied on `GameStarted`: a convoy sunk, captured or
 * unloaded by hand never reaches the delete in `processConvoys`, and a recycled id with a matching
 * turn number would inherit a spent budget.
 */
const attempts = new Map();

/** Entries from another turn; `mayAttempt` already treats them as absent. */
function pruneAttempts() {
    const turn = currentTurn();
    for (const [key, entry] of attempts) {
        if (entry.turn !== turn) {
            attempts.delete(key);
        }
    }
}

function mayAttempt(key) {
    const turn = currentTurn();
    const entry = attempts.get(key);
    if (!entry || entry.turn !== turn) {
        attempts.set(key, { turn, count: 1 });
        return true;
    }
    if (entry.count >= ATTEMPTS_PER_TURN) {
        return false;
    }
    entry.count++;
    return true;
}

function sailHome(unit) {
    if (!mayAttempt(unitKey(unit.id))) {
        return false;
    }
    // ⚠️ The cap lives in `homeTargets`, which hands over no more than MAX_MOVE_PROBES: the convoy
    // simply waits and tries again next turn rather than paying for a search of everything it can
    // reach.
    let probes = 0;
    for (const location of homeTargets(unit)) {
        probes++;
        try {
            if (!Game.UnitOperations.canStart(unit.id, UnitOperationTypes.MOVE_TO, moveArgs(location), false).Success) {
                continue;
            }
            Game.UnitOperations.sendRequest(unit.id, UnitOperationTypes.MOVE_TO, moveArgs(location));
            return true;
        } catch (error) {
            warn(`sending a treasure convoy home failed: ${error}`);
            return false;
        }
    }
    if (probes >= MAX_MOVE_PROBES) {
        log(`no reachable homeland plot among the ${probes} nearest; the convoy holds for a turn`);
    }
    return false;
}

let processing = false;
let scheduled = false;
let scheduledMaySail = false;

/** @param maySail whether this pass may issue movement, or only try to unload. */
function processConvoys(maySail) {
    if (processing || !isTreasureAutoReturnEnabled() || !isLocalTurnOpen()) {
        return;
    }
    processing = true;
    pruneAttempts();
    try {
        const player = Players.get(GameContext.localPlayerID);
        for (const unit of localConvoys()) {
            try {
                if (unload(unit)) {
                    log('a treasure convoy unloaded in the homeland');
                    attempts.delete(unitKey(unit.id));
                    continue;
                }
        /*
         * ⚠️ THE FIRST OWNED TILE IS THE DESTINATION, not the settlement it was aimed at. A course
         * can only name water or the centre, so the convoy is stopped the moment it stands
         * somewhere unloading is legal.
         */
                if (standsWhereItCanUnload(player, unit)) {
                    if (stopJourney(unit)) {
                        log('a treasure convoy stopped at the first homeland tile it reached');
                    }
                    // Home is home: never sail on from here, whatever `maySail` says.
                    continue;
                }
                if (maySail) {
                    sailHome(unit);
                }
            } catch (error) {
                warn(`could not advance a treasure convoy: ${error}`);
            }
        }
    } finally {
        // A settlement taken, lost or grown before the next pass changes where home is.
        forgetHomeDestinations();
        processing = false;
    }
}

// ⚠️ Debounced: every event here can arrive several times for one move.
function scheduleProcess(maySail = false) {
    // ⚠️ Asked here as well as in `processConvoys`, and not a duplicate: switched off, nothing is
    // even scheduled.
    if (!isTreasureAutoReturnEnabled()) {
        return;
    }
    scheduledMaySail = scheduledMaySail || maySail;
    if (scheduled) {
        return;
    }
    scheduled = true;
    setTimeout(() => {
        scheduled = false;
        const sail = scheduledMaySail;
        scheduledMaySail = false;
        processConvoys(sail);
    }, PROCESS_DELAY_MS);
}

let started = false;

/**
 * Installs the listeners, from the entry point rather than a component - a convoy sails for many
 * turns after the screen that produced it is gone.
 * ⚠️ The switch is read per pass, not here: turning it on mid-game has to pick up the convoys
 * already at sea.
 */
export function startTreasureConvoys() {
    if (started) {
        return;
    }
    started = true;

    /*
     * ⚠️ NOT ABOUT YOUR CONVOYS, AND MOSTLY NOT ABOUT YOU - `UnitMoved` is raised once per tile per
     * unit for every player. Two filters before any work: whose unit it is, and whether it is a
     * convoy at all. `LocalPlayerTurnBegin` keeps the unfiltered pass as the safety net.
     */
    const listenPerUnit = (name, maySail) =>
        onLocalPlayerEvent(name, (data) => {
            // ⚠️ Three filters, cheapest first: the switch, then whether this id has already been
            // ruled out, and only then a call into the engine. See `notAConvoy`.
            if (!isTreasureAutoReturnEnabled() || !data?.unit || !couldBeConvoy(data.unit)) {
                return;
            }
            let unit = null;
            try {
                unit = Units.get(data.unit);
            } catch (error) {
                return;
            }
            if (!isTreasureConvoy(unit)) {
                rememberNotAConvoy(data.unit);
                return;
            }
            scheduleProcess(maySail);
        });

    // An id only comes to mean a different unit when one appears or leaves.
    for (const name of ['UnitAddedToMap', 'UnitRemovedFromMap']) {
        onEngineEvent(name, () => notAConvoy.clear());
    }

    for (const name of UNLOAD_EVENTS) {
        listenPerUnit(name, false);
    }
    for (const name of SAIL_EVENTS) {
        if (name === TURN_BEGIN_EVENT) {
            // Belongs to nobody and names no unit; it is the safety net behind the filters.
            onEngineEvent(name, () => scheduleProcess(true));
            continue;
        }
        listenPerUnit(name, true);
    }
    // Refused or cleared orders: worth a look, never worth re-issuing movement for. See the
    // note on SAIL_EVENTS.
    listenPerUnit('UnitOperationsCleared', false);
    listenPerUnit('UnitOperationDeactivated', false);

    // A game loaded mid-session recycles unit ids, so everything keyed by one describes a unit
    // that no longer exists.
    onEngineEvent('GameStarted', () => {
        attempts.clear();
        notAConvoy.clear();
        forgetHomeDestinations();
    });

    // A convoy already at sea when the game is loaded gets its first pass now.
    scheduleProcess(true);
    log('treasure convoy auto-return installed');
}

// ⚠️ TEMPORARY memory probe; see support/memory-probe.js.
registerMemoryGauges('treasure-convoys', { notAConvoy, attempts });
