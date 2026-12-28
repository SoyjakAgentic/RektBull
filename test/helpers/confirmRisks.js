'use strict';
/**
 * Calls a Trade desk call (propose, trade, preview, a CoW quote) the way the page does: refused with risks to
 * confirm, it's called again confirming those ids, until it goes through or is refused for another reason.
 */
async function confirmed(call, input, tries = 6) {
  let ids = [];
  for (let i = 0; ; i++) {
    try {
      return await call({ ...input, ...(ids.length ? { acknowledge_risks: ids } : {}) });
    } catch (err) {
      if (!err.needsAcknowledgement || i >= tries) throw err;
      ids = [...new Set([...ids, ...err.risks.map(r => r.id)])];
    }
  }
}

module.exports = { confirmed };
