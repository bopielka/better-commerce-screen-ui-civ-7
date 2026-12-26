# 05 — `ui/engine/` — talking to the game

No DOM, no knowledge of the screen's model. Everything that reaches the game's C++ side goes
through here — and everything the game raises comes back through here too.

| File | Purpose |
|---|---|
| `events.js` | **every** `engine.on` this mod makes, and the "is this even about me?" filter |
| `stored-setting.js` | **every** setting the player changes and the mod remembers |
| `operations.js` | **every** `ASSIGN_RESOURCE` request |
| `unassign.js` | releasing, and who has to leave with what |
| `resource-slots.js` | `BonusResourceSlots` (camels) |
| `resource-types.js` | a held resource's type and class, and whether it can be assigned at all |
| `resource-identity.js` | **which** resource a record names - value AND off-map flag - and its origin settlement |
| `mod-storage.js` | this mod's `localStorage` namespace, and the game-seed key every store files under |
| `merchant.js` | buying a merchant, walking it, signing the route |
| `merchant-orders.js` | the standing order a bought merchant carries, turn after turn |
| `save-store.js` | per-game state written INTO THE SAVE through the game's `Catalog`: merchant orders, the trade queue, resource locks, settlement priorities |
| `trade-queue.js` | trade actions planned for when the turn turns |
| `resource-locks.js` | resources pinned in place (in the save); obeyed by `unassign.js`, cleared when one leaves |
| `resource-lock-setting.js` | the Options switch for the padlocks, split out so `ui/options/` never reaches the save |
| `treasure-convoys.js` | sends loaded Treasure Convoys home, unloads them, and announces it |
| `treasure-return-setting.js` | the switch that turns that off; **on** by default |
| `tooltip-setting.js` | the switch that hides every tooltip this mod draws; **off** by default |
| `diplomacy.js` | proposing "Improve Trade Relations" |
| `wait.js` | waiting for a queued operation to land |
| `turn.js` | whether the local turn is still open; asked before every automatic command |
| `age.js` | which age this is, worked out once per age |
| `shift.js` | is Shift held? |

---

## `events.js` — the single door to `engine.on`

⚠️ **The engine's events are not about you.** `UnitMoved`, `UnitMoveComplete`,
`UnitMovementPointsChanged`, `ResourceAssigned`, `ConstructibleChanged` and the rest are
raised for **every player in the game**. A late-game AI turn raises thousands of them, and
until 1.9 this mod woke on all of them — typically to walk the local player's whole unit list
and conclude that somebody else's scout had moved. It was the largest thing this mod ever
cost a frame.

The game's own components do not work that way. `panel-action.ts` opens `onUnitMoved` with

```js
if (data.unit.owner !== GameContext.localPlayerID) { return; }
```

and `panel-production-chooser.ts` asks the plot who owns it for `ConstructibleAddedToMap`.
This module is that check, written once.

```js
onEngineEvent(name, handler)              // → a handle, or null
onLocalPlayerEvent(name, handler)         // the same, everybody else's dropped first
onEngineEvents(names, handler, { localPlayerOnly = true })
stopEngineEvents(handles)                 // takes a whole list off again
logEventStats()                           // diagnostics only; see below
```

The owner comes from the payload's own fields, in the game's own names: `unit`, `constructible`,
`cityID`, `city`, `targetCity` (⚠️ `ResourceUnassigned` names only the settlement the resource
LEFT), `player`, `owner`, and failing those a `location` asked of the map. An unknown owner always
counts as ours.

⚠️ **`NotificationAdded` carries its owner only on `id`** — what `panel-action` and the
notification-train model read — so without it every AI notification passed as the local
player's. `id` is read only for the names in `OWNER_ON_ID`: in other payloads it need not be about
a player.

### One `engine.on` per event name, however many listeners

⚠️ **Six modules here want the same handful of names.** `LocalPlayerTurnBegin` has six
subscribers, `ResourceUnassigned` and `ResourceCapChanged` four each, `ResourceAssigned` and
`TradeRouteChanged` three, `UnitMoved` and `UnitMoveComplete` two. Every one of those used to be
its own `engine.on`: **53 subscriptions over 27 distinct names**, so one thing happening in the
game crossed into this mod's JavaScript up to six times, and the same payload was then asked "was
that mine?" up to six times over.

The subscription is now shared. The first listener for a name installs one dispatcher, the rest
join a list behind it, and the last to leave takes it off again. The owner is worked out **at most
once per event**, lazily — a name whose listeners are all unfiltered never asks, which matters
because for a payload carrying only a `location` that question is a map query.

⚠️ **The handle is the identity now, not the function.** `engine.off` never sees a listener's own
function at all, only the shared dispatcher, so a handle must be kept if the listener is ever to be
removed. A listener that throws is caught and logged; it cannot stop the ones behind it.

⚠️ **A name's listener list is replaced, never changed in place** (copy-on-write). A handler may
unsubscribe or subscribe from inside its own dispatch and the walk still sees the list it started
with, without copying it for every event — thousands of them per AI turn.

### Measuring it

`logEventStats()` prints, per event name, how many arrived since the last call and how many
milliseconds this mod spent hearing them — sorted by cost. It is **diagnostics only**: with
`DIAGNOSTICS` off nothing is counted and the entry point does not even install the turn-begin
listener that prints it.

⚠️ This is the **first** measurement to take when the report is "the game runs slowly with this mod
on". Everything this mod hears goes through one dispatcher, so one counter measures the whole mod,
and it answers the question reading the code cannot: which names actually arrive in their
thousands in *that* player's game.

⚠️ **An unknown owner is never filtered out.** Not every payload carries one, and dropping an
event because we could not name its owner would trade a performance problem for a correctness
one — the failure mode this mod's history is full of, where a missing trigger looks exactly
like a feature that does nothing. `CityTransfered` is the case that settles it: a settlement
changing hands is precisely when the owner on the payload is the ambiguous part.

⚠️ **`engine.off` needs the same function reference that was registered.** That is what the
handles carry, and it is why nothing should pass an inline arrow to `engine.on` and forget it.
Three separate leaks in 1.8 were exactly that mistake; see the changelog for 1.9.

Where the payload names an owner, by observation of the game's own sources:

| Field | Events |
|---|---|
| `unit` | every `Unit*` event |
| `constructible` | `ConstructibleBuildCompleted` |
| `cityID` / `city` | the city events |
| `player` | `ResourceAssigned`, `ResourceUnassigned` |
| `location` only | `ConstructibleAddedToMap` — the plot is asked instead |

---

## `stored-setting.js` — the single door to a remembered setting

Every remembered switch and choice — factories-first, imports-first, the gathering switches,
the happiness dropdown, treasure auto-return, hidden tooltips, resource locks allowed — reads,
writes and checkpoints through here. What each module keeps is the part that is theirs — the
option name, the default, and what the value means. The plumbing is here.

```js
storedSwitch({ option, defaultValue, label, changedEventName })   // → { isOn(), set(value) }
storedChoice({ option, values, defaultValue, label, changedEventName, describe })  // → { get(), set(value) }
```

`changedEventName` is optional, and only a setting something actually listens for passes one:
hidden tooltips (`TooltipSettingChangedEventName`) and resource locks
(`ResourceLocksChangedEventName`). A switch nobody listens to raises nothing.

⚠️ **`UI.getOption` answers 0 for an option nobody has ever set**, which is indistinguishable
from an option deliberately set to 0. So nothing is stored raw: a switch stores 1 for off and
2 for on, and a choice stores its index plus one. 0 always and only means "never touched".
This has bitten the mod twice — once when factories-first changed its default from off to on,
and once for the happiness dropdown, whose first value ("Never") **is** 0.

⚠️ **`Configuration.getUser().saveCheckpoint()` is what makes it survive the game closing.**
Without it the option lasts the session, which reads to a player as a switch that does not
stick.

⚠️ **The option NAMES are the compatibility surface.** They are written out in full in each
caller, not derived, so grepping for one finds it. Changing one loses the player's setting.

---

## `operations.js` — the single door to `PlayerOperations`

Every one of these is the **same** player operation, `ASSIGN_RESOURCE`, told apart only by
its arguments:

| Intent | Arguments |
|---|---|
| assign | `{ Location, City }` (+ `Flags: true, ID` off-map) |
| release one | `{ Location, City, Action: Deactivate }` (+ `ID` off-map) |
| empty a settlement | `{ ResourceType: NO_RESOURCE, City, Action: Clear }` |

`Location` is `GameplayMap.getLocationFromIndex(resourceValue)`. This mirrors `assignResource`
and `unassignResource` in the game's `commerce-screen-model.ts`.

⚠️ An **off-map** resource's value is an id, not a plot, so `Location` alone names a different
resource; the game names it by `ID`. On-map args are byte-for-byte what shipped before.

### Exports

```js
canAssign(cityID, resourceValue, isOffMap = false)            // → boolean
requestAssign(cityID, resourceValue, isOffMap = false)        // sends without re-checking
canUnassign(cityID, resourceValue, isOffMap = false)          // → boolean, guards null/undefined/-1
requestUnassign(cityID, resourceValue, isOffMap = false)      // sends without re-checking
requestClearSettlement(cityID)                                // one operation, not one per resource
isAssignmentLocked()                                          // → the game has assignment shut altogether; one cheap read
assignRefusalReasons(cityID, resourceValue, isOffMap = false) // → localised strings; diagnostics only
```

⚠️ **Everything that talks to `PlayerOperations` belongs here.** This module already said so
and three other modules had grown their own copies anyway — the planner, the unassign sequence
and this file each had a `canAssign` differing only in argument order, which is exactly how
two of them come to disagree about what a refusal means.

`assignRefusalReasons` exists because `canStart` answers `{ Success, FailureReasons }` and the
reasons are localisation keys the game shows as tooltips elsewhere. The placement loop needs
only the yes/no; the reasons are what turns "nothing could be placed" into something a player
can act on. Used only by `explainWhyNothingFits` in `ui/planner/place.js`.

⚠️ `Game.PlayerOperations.canStart` is **the single most expensive call in this mod.** Anything
that asks it in a loop must cache (see `forgetEligibility` in `ui/planner/scoring.js`) or skip
settlements that cannot possibly accept anything (see `ui/screen/assign-notification.js`).

⚠️ `sendRequest` only **queues**. See `wait.js` below.

---

## `resource-identity.js` — which resource a record names

A resource's `value` is its **plot index** - unless it is off-map, where it is an id from a
separate sequence, and the two can be equal (the game added `DoesMatchResource` in 1.5.1 for this).
So `value` alone is ambiguous, and everything that collects or compares resources goes through:

```js
copyKey(resource)            // Set/Map key: the bare value on-map, `o<id>` off-map
sameCopy(a, b)               // value AND off-map flag
copyFromEvent(data)          // ResourceAssigned/Unassigned payload → { resourceValue, isOffMap }
resourceHashOf(value, offMap) // getResourceOnPlot / getOffMapUniqueResourceFromId
originCityOf(value, offMap)  // getOriginCity / getOffMapResourceOriginCity; may be null off-map
```

Both shapes are accepted: an engine entry (`value`, `isOffMap`) and a record (`resourceValue`,
`isOffMap`). Every record the mod builds carries `isOffMap`, as the screen's own do.

⚠️ The on-map key is the **bare value** on purpose: resource locks in existing saves
(`<city>.<plot>`) still match. An off-map lock is `<city>.o<id>`.

⚠️ `place.js`'s `scope` and `auto-assign.js`'s `known` hold `copyKey`s, not values.

---

## `unassign.js` — releasing, with companions

Mirrors the game's own `unassignResource` exactly: `ASSIGN_RESOURCE` with
`Action = Deactivate`. Going through `PlayerOperations` rather than poking the model keeps the
engine the single source of truth, and the screen refreshes itself through the
`ResourceUnassigned` event it already listens for.

The model's own `unslotSelectedResource()` is deliberately **not** used: it works on whatever
is currently selected, so driving it would mean selecting each resource first — and for the
bulk case that pushes the selection signal through one change per resource.

### Why it is asynchronous

A resource that carries slots (a camel) cannot be removed in one pass: taking it out shrinks
the settlement's capacity, so its companions have to actually *land* first. The first attempt
fired everything at once and the result was exactly that — the companions went, the camel
stayed, and the next click charged two more companions for a removal that no longer needed
any.

So each step waits for the engine to confirm, and **the decision is made by asking `canStart`
rather than by arithmetic**: companions are pulled one at a time and only until the resource
the player actually clicked is accepted.

⚠️ **`unassignSettlement` and `unassignEverySettlement` bypassed this entirely whenever a
settlement held a LOCKED resource** (2026-09-20/21 bug report, fixed in four parts):

1. `requestClearSettlement` cannot spare a locked resource, so a mixed settlement fell to a plain
   per-resource loop that called `unassignIfAllowed` directly - no companion freed first. A camel
   processed before enough else had actually left stayed stuck, refused by the engine for the
   exact reason this section describes. Fixed by building a `{cityID, slottedResources}` shape
   from the raw `getAssignedResources()` list and going through `release()` like every other
   caller. `operations.js`'s `unassignIfAllowed` had no other caller left and was removed with it.
2. That exposed a second bug: `companionCandidates` drew from `settlement.slottedResources`
   without knowing about locks, so freeing room for the camel could pick the player's own LOCKED
   resource as the sacrifice - the one thing locking it was meant to prevent. Fixed in
   `companionCandidates` itself (see resource-slots.js), not by filtering every caller's list.
3. Even with both of those fixed, a camel could still get stuck: `companionCandidates` is a
   reserve drawn from whatever is NOT in `doomed`, which works for `unassignOne` (almost the
   whole settlement qualifies) but not a bulk clear, which dooms nearly everything AT ONCE -
   once locked resources are excluded there is often no reserve left to draw from at all. Fixed
   by `slotGrantingLast`, which sorts camels to the end of a bulk `doomed` list so their own
   bulk-mates leave first and make room naturally, with no reserve needed.
4. **Even with the camel tried dead last, it still failed** - the actual root cause, found by
   probing `canStart`'s own reply: `waitForEngineEvent('ResourceUnassigned')` resolved after
   every one of the bulk's earlier releases, yet `getAssignedResources()` still reported the
   FULL original count by the time the loop reached the camel. The event can fire before the
   settlement's own state has caught up - it is not merely "fires for every player" the way
   `ResourceAssigned` is, which is the trap `place.js`'s `awaitAssignment` already avoids for
   assigning by polling the settlement directly instead of trusting an event. A plain resource's
   `canUnassign` never depends on that state, so nothing surfaced this until a camel's did. Fixed
   by `awaitReleased`, the same poll (mirrored from `awaitAssignment`) checking absence instead
   of presence, used in place of `waitForEngineEvent` for every release `release()` makes.
5. **That fix made a bulk clear crawl** (2026-09-21 bug report: correct, but visibly one resource
   at a time). `awaitReleased` was being awaited after *every* release, including ordinary ones -
   but an ordinary resource leaving only ever frees room, so no other ordinary resource's
   `canUnassign` depends on it having actually landed yet. `release()` now sends every ordinary
   resource in `doomed` back to back with no wait, then - only if there is a slot-granting one to
   process - spends a single `awaitSettlementDropTo` poll (checking the settlement's assigned
   *count*, not one resource's absence) before handing the slot-granting resources to the
   unchanged, carefully-sequenced `releaseOne`. The wait moved from "after every resource" to
   "once, right before it is actually needed."

### Exports

```js
unassignOne(settlement, slottedResource)                // → Promise<number released>
unassignSettlement(cityID)                              // → Promise<number released>
unassignAllOfTypeInSettlement(settlement, resourceType) // → Promise<number released>
unassignEverySettlement()                               // → Promise<number released>
freeRoomForMove(sourceSettlement, slottedResource, targetCityID) // → Promise<boolean>
```

`freeRoomForMove` is the *drag* case: moving a camel out shrinks the old settlement's
capacity by two, so the engine refuses the move outright — which is why dragging a camel out
of a full settlement silently did nothing. Same treatment, one companion at a time, only for
as long as the engine keeps refusing. Called from `ui/screen/bulk-assign.js`.

---

## `resource-slots.js` — resources that carry their own slots

Camels grant two extra slots **in the database, not in code**:

```xml
<Row ResourceType="RESOURCE_CAMELS" ... BonusResourceSlots="2" .../>
```

`BonusResourceSlots` is a schema column defaulting to 0, so reading it covers every resource
that ever gains the property — including ones added by DLC or another mod. **Nothing here
mentions camels by name, on purpose.**

```js
grantsBonusSlots(resourceType)  // → boolean
firstSlotGrantingType()         // → the first slot-granting type in table order (camels), or null
companionCandidates(settlement, doomed)  // → array, best candidate first
```

`companionCandidates` is a **queue to draw from, not a list to remove**. The caller pulls one
at a time and stops the moment the engine accepts what it actually wanted to remove — that is
what keeps the settlement from losing more than the situation demands.

⚠️ **A LOCKED resource is never a candidate** (2026-09-20 bug report, fixed) — checked here, via
`isResourceLocked(candidate.cityID, candidate.resourceValue)`, rather than trusting every caller
to filter its `settlement.slottedResources` first. `unassign.js` hands this whatever a settlement
currently holds, locked resources included, because they are still legitimately slotted; nothing
upstream removes them. Without the check here, freeing room for a camel during Unassign All could
pick the player's own locked resource as the sacrifice — the exact thing locking one is for.

Order and safety:

- from the **end** of the settlement's list backwards — the most recently slotted resources
  go first, which is what the player expects to lose;
- resources that grant slots themselves are **never** candidates — removing one would shrink
  capacity again and turn this into a cascade;
- the queue is **capped at the number of slots actually going away**, so a misjudgement
  cannot strip the settlement.

⚠️ The index behind these is built from the age's `GameInfo.Resources` and reset through
`support/game-data.js`. The Trade Routes camel sort tab reads `firstSlotGrantingType()` rather
than scanning the table again, so there is one answer per age.

---

## `merchant.js` — buying a merchant and sending it

```js
isMerchant(unit)                              // → boolean
tradeCapacityWith(leaderId)                   // → { capacity, used }
localMerchants()                              // → every merchant this player owns
purchaseSite(preferredCityID, targetCity)     // → { city, offer } — who actually buys
purchaseAndCollectMerchant(cityID, definition)// → Promise<unit|null>
forgetMerchantOffers()                        // drops the cached prices and purchase answers
approachLocations(unit, city)                 // → plots to walk to, best first (probe-capped)
moveMerchant(unit, location)                  // MOVE_TO
canSignRoute(unit, location) / signRoute(…)   // MAKE_TRADE_ROUTE
goldBalance() / unitKey(unitID)
turnsUntilRouteOpens(unit, location)          // pathfinds; see below
```

⚠️ **Offers are cached, and the cache has two owners.** The Commerce screen clears it when prices
may have moved, and the trade queue clears it at the start of every `LocalPlayerTurnBegin` pass —
without that, a queue running with the screen closed bought against the prices and `canBuy` from
whenever the tab was last open. The merchant-type indexes and the offer cache are also reset
through `support/game-data.js`.

### ⚠️ `approachLocations` is probe-capped, and that cap is a turn-time fix

`Units.getPathTo` is a **full pathfinder query**. This function used to run one for *every plot
the target settlement owns* — a developed Exploration-age city owns thirty to fifty — and
`advance` then put every plot that came back through `moveMerchant`, which pathfinds again
inside `canStart`. **Eighty searches per merchant per attempt.**

⚠️ And the expensive case is the one that actually happens. A search that **succeeds** stops
when it reaches the target; a search that **fails** must exhaust everything the unit can reach
before it can say so. A merchant that cannot get there — unexplored ocean, a war in the way —
therefore paid the most expensive possible query, forty times over, three times a turn (the
attempt cap), for every merchant under an order. All synchronous, all at
`LocalPlayerTurnBegin`, where movement is handed back and the pass is woken.

That is tens of seconds on a big Exploration map, and CPU does not fix it: it is one thread
asking the engine for hundreds of failed A* searches.

`MAX_PATH_PROBES = 10` and `ENOUGH_REACHABLE = 3` bound it. Nearest-first is what makes the cap
safe rather than merely cheap — the plots are sorted by distance **from the unit**, so the ones
probed first are on the unit's own side of the settlement, which for the case this list exists
for (a ship approaching an inland capital) are exactly the coastal ones. When the cap bites,
the settlement centre is still handed back, the engine still refuses, and the attempt is still
counted — the behaviour is unchanged, only the bill is.

⚠️ **`turnsUntilRouteOpens` pathfinds too.** Its one caller, the errand row in
`trade-buy-merchant.js`, caches the answer per merchant and destination; anything else that calls
it on a tab drawing twenty cards needs the same.

The three engine calls are the game's own, taken from where the game makes them:

| Step | Call | Taken from |
|---|---|---|
| buy | `CityCommandTypes.PURCHASE`, `{ UnitType: hash }` | `Construct()` in `production-chooser-helpers.js` |
| walk | `UnitOperationTypes.MOVE_TO` | the plain operation |
| sign | `UnitCommandTypes.MAKE_TRADE_ROUTE`, `{ X, Y }` | `checkAndStartTradeRoute()` in `trade-route-chooser.js` |

⚠️ **`WorldInput.requestMoveOperation` is deliberately not used**, although the game's own
"send merchant" button uses it. It is the right-click handler: it probes for an attack first
and can open a **declare-war confirmation**, which must never come out of a button labelled
"buy a merchant". Holistic QoL+ avoids it for the same reason and says so in a comment.

⚠️ **A merchant is `MakeTradeRoute` on the unit definition, never the type name.** Six civs
field their own — Vaishya, Watonathi, Mandarin, Tajiro, Hangshang — and matching
`UNIT_MERCHANT` would leave those civs with a button that never worked.

⚠️ **The argument to `MAKE_TRADE_ROUTE` is the target settlement's own plot**, never the plot
the merchant stands on. The command asks "open a route with the settlement at X,Y".

⚠️ **The new unit is found by diffing the merchant list, not by listening for
`UnitAddedToMap`.** The game's own unit-flag manager documents why it avoids that event:
"event race condition in looking up a valid Unit" — it can arrive before the unit can be read
back. `purchaseAndCollectMerchant` waits for `CityMadePurchase` and then polls every 50 ms for
up to 1000 ms of **wall-clock** time. ⚠️ A frame count never ends when the frame loop stalls, and
that would leave the trade queue's one-at-a-time guard shut for the session.

What a merchant costs is asked through `canStartQuery` — the same call the production chooser
makes — because it answers for every unit type at once and its `result` carries the reason for
a refusal, which is what the tooltip needs when the button is dark.

---

## `merchant-orders.js` — "go there and open the route"

```js
orderMerchantTo(unit, city)      // file the order and act on it now
clearMerchantOrder(unitID)
merchantsOrderedTo(city)         // every merchant carrying an order for that settlement
merchantsBoundForPlayer(leader)  // …for any settlement of one leader
idleMerchants() / nearestIdleMerchant(city)   // merchants no order has spoken for
startMerchantOrders()            // installs the listeners; called from the entry point
MerchantOrdersChangedEventName   // window event: an order was given, finished or dropped
```

A purchase is one click, the journey is several turns, and the route can only be signed once
the merchant is close enough. The shape is the one **Holistic QoL+** arrived at for the same
problem (its "merchant route continuation" patch):

1. An order is `(merchant, target settlement)` and is **stored**, so it outlives the Commerce
   screen being closed.
2. Every pass **tries to sign first** and only walks when signing is refused. No distance is
   computed anywhere — `canStart` is the only thing that knows how far is close enough, and
   the rules differ between ages and between land and sea.
3. The order is dropped the moment the route is signed or the settlement is gone.

⚠️ **THE ATTEMPT CAP IS NOT TIDINESS — WITHOUT IT THE GAME FREEZES.** The engine answers a
move request it cannot honour by firing `UnitOperationsCleared` / `UnitOperationDeactivated`,
which is exactly what this module listens for. A merchant that cannot reach its target
re-requests, is refused, is woken by its own refusal, and the cascade never ends. Three tries
per unit per turn; a deliberate click resets the budget. Holistic QoL+ documents the same
freeze.

⚠️ **Nothing is sent once End Turn is pressed** (`isLocalTurnOpen` in [`turn.js`](#turnjs--is-the-turn-still-open)). The end-turn automation walks merchants along their queued course and raises the
very events a pass runs on; a route signed then is a command after `sendTurnComplete`, the engine
un-readies the turn while the button still shows "please wait", and the turn never ends. Reported
against 1.19 with `net_message_debug.log` showing "movement remaining after completing automation"
followed by `MAKE_TRADE_ROUTE` on the same merchant. The next `LocalPlayerTurnBegin` pass picks the
order up. Signing a route also spends one of the three tries per turn - counted on the send, never
on the `canStart` question, which a walking merchant is asked on every tile.

⚠️ **Most passes are sign-only.** `UnitMoved`, `UnitMoveComplete`, `UnitOperationsCleared`,
`UnitOperationDeactivated` and `UnitRemovedFromMap` may only *try to sign the route*. Movement
is re-issued from `LocalPlayerTurnBegin` and from the click that gave the order, and nowhere
else. A pass that re-issued movement on every `UnitMoveComplete` would drag the merchant back
onto its errand the instant the player moved it anywhere else — and it is also the pass that
feeds the refusal cascade above.

⚠️ The processing pass is **debounced** (160 ms) and carries a re-entrancy guard: every event
it listens for can arrive several times for one move, and each pass talks to the engine about
every merchant. Two passes that fall in the same window merge, and the one that may move wins.

⚠️ The listeners are wrapped in an arrow rather than handed `scheduleProcess` directly: the
engine passes the event payload to the listener, and a payload object is truthy — passing the
function straight in made **every** event a moving one.

### A merchant waiting on the limit sleeps (Modern)

In the Modern age a merchant opens its route from where it stands, so one under an order that the
trade limit refuses just waits - and the game asked for its orders every turn. `advance` now puts
it to sleep (`UNITOPERATION_SLEEP`) while `used >= capacity` with the target's owner, and once
there is room wakes it (`UNITCOMMAND_WAKE`) and runs a sign-only pass 500 ms later (user's
instruction, 2026-10-30). A refusal with room to spare - war, spent movement - leaves it awake.
⚠️ Not yet confirmed in game whether a sleeping merchant can sign without being woken first;
`[sleep-probe]` lines in `UI.log` record each decision until that is settled.

### Stored in the save — `save-store.js`

Merchant orders (unit key → target plot index **plus one**, so zero can mean "no order"), the
trade queue (plot index → step), resource locks (`city.plot` → 1) and settlement priorities
(city key → code, see [options](11-options-and-persistence.md)) are written **into the save file** through the game's own
`Catalog` (`/core/ui/utilities/utility-serialize.js`): dynamic properties of the local player,
catalog `NajaneBetterCommerce`, object `state`, one key per store. Loading a save brings back
exactly the orders and queued requests it was saved with. The `.modinfo` still declares
`AffectsSavedGames = 0`: a save loads without the mod, the properties simply sit unread.

⚠️ **Why not the seed-keyed `localStorage` any more** (user's instruction, 2026-10-30): the seed
survives a reload, so every save of one game shared one store — a route planned after saving
leaked into the older save, one cancelled later vanished from it. Same move as
`najane-recurring-diplomacy`.

⚠️ **One property per store**, the whole map as `key=value,key=value`. A `SerialObject` can never
drop a key, so one key per merchant would grow the save with every unit id ever ordered.

⚠️ **A player-catalog write is queued** — a read in the same frame still returns the old value.
Each store is read from the save once per game and served from memory after that;
`save-store.js` is its only writer. The memory is dropped through `support/game-data.js`
(`GameStarted`, `GameAgeEnded`) and the catalog's listener disposed with it.

⚠️ **Migration, once:** the first time a store is opened, the current game's entries in the old
`modSettings` section (`merchantOrders` / `tradeQueue` / `priorities`, keyed by seed) are carried into a save that
has none of its own, and deleted from `localStorage` either way. An older save loaded first after
the update therefore gets the in-flight orders once; from then on every save is exact.

⚠️ The merchant list and what each merchant is doing are read once per **snapshot** and shared by
every card that asks during it (`idleMerchants`, `nearestIdleMerchant`, `merchantsOrderedTo`,
`merchantsBoundForPlayer`). Per-unit bookkeeping is dropped together with the order.

### Merchants that never arrive

A merchant lost at sea, killed by a raider or disbanded takes **nothing** with it: the order is
a number in this mod's store in the save and the engine does not know it is there. Every processing pass
therefore prunes the stored orders against the live merchant list, and announces the change.

⚠️ The store is an enumerable map of the unit keys that have an order. Without that, a drowned
merchant's order can never be found again to be cleared, and **unit ids are recycled**: the next
merchant born with that id would silently inherit a dead one's errand.

⚠️ Pruning is **skipped entirely** when the merchant list could not be read. An empty list
means "they are all gone"; a failed call means nothing at all. `readMerchants()` returns
`null` for the second case precisely so the two cannot be confused — treating them the same
wipes the orders of merchants that are alive and walking.

⚠️ `merchantsOrderedTo` answers from **the order alone**, never "is it still travelling": a
merchant that has arrived and waits for a trade slot is off the road but already sent. That is
safe only because the order is kept honest at both ends — a merchant the player calls back has
its order dropped (`forgetOrderIfAbandoned`), and one that has merely arrived keeps it
(`standsOnLandOf`).

⚠️ `merchantsBoundForPlayer` is what stops the mod selling the same trade slot twice. Capacity
is counted **per leader**, not per settlement: with one slot free and a merchant already on its
way to one of Amina's cities, a second merchant sent to a different city of hers arrives to a
slot that is spoken for. No card can know that from its own status — the projection behind it
was made before the first merchant left.

⚠️ The target is stored as a **plot**, not as a `ComponentID`. A settlement that changes hands
keeps its plot and gets a new id, so the order still means what the player meant by it — "that
place" — and the route command is refused on its own terms if the new owner cannot be traded
with.

---

## `diplomacy.js` — proposing "Improve Trade Relations"

```js
tradeRelationsOffer(leaderId)   // → { project, args, cost, canStart, reasons } | null
influenceBalance()              // → number
proposeTradeRelations(leaderId, offer)   // → boolean, sent or not — not accepted or not
```

The treaty that, if the other leader accepts, raises the Trade Route limit with them by one —
what the gold-plus-Influence button on a limit-blocked trade route card proposes before buying
a Merchant regardless. See [screen: tabs](10-screen-tabs.md) for the button itself.

⚠️ **Proposing it is not the same as it taking effect.** `DIPLOMACY_ACTION_IMPROVE_TRADE_RELATIONS`
is `Opposed="true"` in the game's own data (`base-standard/data/diplomacy-actions.xml`) — the
other leader can refuse it, same as any treaty. `canStart` only answers "may I ask", never
"will they say yes", and a request that goes through spends the Influence regardless of the
answer (`RejectionRefundsInfluence="true"` gives it back on a refusal, but only once the
refusal actually happens).

⚠️ **`BaseDuration="0"` in the data, and it is not read from anywhere here on purpose.** This
mod does not know how many turns a reply takes and does not claim to. What it sends
afterwards — a merchant, via `merchant-orders.js` — already retries opening the route every
turn on its own, which is the right way to wait on an uncertain outcome: do the one thing that
is certain (send the merchant), and let the part that depends on someone else's answer resolve
in its own time. `trade-buy-merchant.js`'s `improveAndSend` therefore never waits on the
proposal before buying — the two are independent operations and neither needs the other to
have resolved.

⚠️ **Asked through `Game.Diplomacy.getProjectDataForUI`**, the exact call the diplomacy hub's
own `DiplomacyManager.queryAvailableProjectData` makes to build its list — not reconstructed
from `GameInfo.DiplomacyActions`. Every rule the game enforces (cost rising after each
successful use, a cooldown after a refusal, needing to have met them, not at war) already
comes back through `canStart`'s `Success` / `FailureReasons`; none of it is re-derived here,
matching `assignRefusalReasons` in `operations.js`.

⚠️ **`sendRequest` QUEUES the request; it does not perform it.** For the frame or two before
the game core plays the operation back, `canStart` still answers "yes, you may propose" — it
is describing a game state the request has not reached yet. So `proposeTradeRelations` records
the leader in `proposedThisTurn`, and `tradeRelationsOffer` forces `canStart: false` for
anyone in that set, with the engine's own `LOC_DIPLOMACY_ACTION_FAILURE_DUPLICATE_PROJECT` as
the reason (through the same `REASON_OVERRIDES` table, so the player never sees two different
sentences for one situation). This is **not** second-guessing the rules — `BaseDuration="0"`
means the action resolves at the end of the turn it was proposed in, so "proposed this turn"
*is* the engine's own answer, said a few frames earlier. Without it, the redraw a click
triggers faithfully restored the button bright and priced on an action that could no longer be
taken. Cleared on `LocalPlayerTurnBegin` (a refusal frees the action again, and the turn
boundary is where that happens whichever way it went) and on `GameStarted`. The engine's real answers arrive with
`GameCoreEventPlaybackComplete`; see [screen: tabs](10-screen-tabs.md).

⚠️ Influence cost is read from `project.targetList1.find(entry => entry.targetID === leaderId)`
— matched against the `leaderId` THIS call asked about, not against `DiplomacyManager
.selectedPlayerID` the way the diplomacy hub's own `getCostFromTargetList` does. That helper's
match only holds while the hub is open with that leader selected, a precondition this mod does
not have — it is never called from the hub.

---

## `wait.js` — waiting for a queued operation

```js
waitForEngineEvent(eventName, timeoutMs = 500)   // → Promise<void>
```

Listens through `events.js` (local player only), and races it against a wall-clock timer.

⚠️ **The timeout matters as much as the event.** An operation the engine drops would otherwise
leave the sequence hanging forever.

Used for `ResourceUnassigned` and `ResourceAssigned`. ⚠️ Note that `ResourceAssigned` fires
for *every* player — see [Platform notes](03-platform-notes.md) and `ui/planner/place.js`,
which for that reason polls the settlement directly instead.

---

## `turn.js` — is the turn still open

```js
isLocalTurnOpen()   // false from the moment End Turn is pressed; "cannot tell" is false too
currentTurn()       // Game.turn, or 0
```

⚠️ **Nothing the mod does by itself may be sent once End Turn is pressed.** The end-turn automation
moves units and raises the events the automatic passes run on, and a command sent then un-readies
the turn. Four callers, and each has a pass on `LocalPlayerTurnBegin` that picks up what was held:

| Caller | Where it asks |
|---|---|
| `merchant-orders.js` | before each merchant's order is advanced |
| `treasure-convoys.js` | at the start of a pass |
| `planner/auto-assign.js` | before a pass, never inside one — a rebuild stopped halfway would leave the empire unassigned |
| `planner/hands-off.js` | before each release; the check itself still **adopts** while others play |

What the player clicks is not guarded: it goes out as in the unmodded game.

---

## `age.js` — which age this is

```js
isFactoryAge()       // AGE_MODERN — cached
isExplorationAge()   // AGE_EXPLORATION — cached
```

Both answers are dropped through `support/game-data.js` when the age's data is replaced.

⚠️ `Database.makeHash` is a **lookup, not a constant**, so `isFactoryAge` works the answer out
once and keeps it: the planner asks this for every resource–settlement pair it scores, which
is hundreds of thousands of hashes over one "Assign All". The age changes only together with the
data behind it, and that is exactly when the cache is reset.

It lives in `engine/` rather than beside the Factory tab that first needed it because three
modules across two layers ask the question, and the planner asking a *screen* module meant the
assignment engine could not be loaded without the UI behind it.

---

## `shift.js` — is Shift held?

```js
isShiftHeld()   // → boolean
```

`Input.isShiftDown()` asks the engine directly and works in every input context — the game's
own tooltip manager uses it the same way to shorten the tooltip delay.

⚠️ The first attempt tracked DOM `keydown`/`keyup` instead and **never once reported Shift as
held**: this UI does not deliver the engine's modifier state through DOM keyboard events.

⚠️ **There is no DOM fallback.** Core's own tooltip manager calls `Input.isShiftDown()`
unguarded, so a build without it has no working tooltips either — while the fallback cost window
capture listeners on every key and click of the session. If the call is missing or throws,
`isShiftHeld` answers false and warns **once** (`hover-highlight.js` asks on every frame of mouse
movement).

`ui/screen/shift-click.js` and `ui/screen/resources-tab.js` still try `event.shiftKey` first
(`event.shiftKey || isShiftHeld()`). Do not rely on it alone: one build reported `shiftKey: false`
on mouse events with Shift held — see [Platform notes](03-platform-notes.md).
