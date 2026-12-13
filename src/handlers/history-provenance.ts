import { createHash } from 'node:crypto';
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';

/** Record only origin and a hash for new input. Existing transcript bytes are never rewritten. */
export function setupHistoryInputProvenance(pi:Pick<ExtensionAPI,'on'|'appendEntry'>):void {
  pi.on('input',(event)=>{
    if(!event.text)return;
    const author=event.source==='interactive'?'human':event.source==='extension'?'agent':'unknown';
    try { pi.appendEntry('history-input-origin',{
      version:1,
      fingerprint:createHash('sha256').update(event.text.trim()).digest('hex'),
      author,
      transport:event.source,
    }); } catch { /* Missing provenance must never block user input. */ }
    return {action:'continue'};
  });
}
