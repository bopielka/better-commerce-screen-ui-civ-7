/**
 * Whether the local player's turn is still open, and which turn it is.
 *
 * ⚠️ NOTHING THIS MOD DOES BY ITSELF MAY BE SENT ONCE END TURN IS PRESSED. The end-turn automation
 * moves units along their queued course and raises the very events the automatic passes run on; a
 * command sent then un-readies the turn while the button still shows "please wait"
 * (`panel-action.js`), and the turn never ends. Reported against 1.19 for merchants.
 *
 * ⚠️ For AUTOMATIC work only. What the player clicks goes out as in the unmodded game.
 *
 * In engine/ because merchants, convoys and the planner's two watchers all ask. Two reads per
 * call, no `canStart`.
 */
import { warn } from '../support/diagnostics.js';

export function currentTurn() {
    try {
        return Number(Game.turn);
    } catch (error) {
        return 0;
    }
}

/**
 * ⚠️ Cannot tell = closed: a skipped pass costs a turn, a wrong command costs the game. Every
 * caller also runs on `LocalPlayerTurnBegin`, so what is skipped here is picked up there.
 */
export function isLocalTurnOpen() {
    try {
        return !GameContext.hasSentTurnComplete()
            && Players.get(GameContext.localPlayerID)?.isTurnActive === true;
    } catch (error) {
        warn(`could not read whether the turn is still open: ${error}`);
        return false;
    }
}
