// Digest sent: the summary email went out, so clear what it reported (events and resolved records
// up to its cutoff) and note the time: the next summary covers what happened since. If the email
// fails this node never runs, and the next summary has both halves.
const sd = $getWorkflowStaticData('global');
const cutoff = $('Build digest').first().json.cutoff || now;
sd.events = (sd.events || []).filter((e) => Date.parse(e.t) > cutoff);
sd.resolved = (sd.resolved || []).filter((r) => r.resolved_at > cutoff);
sd.digest_at = cutoff;
sd.wouldfix = (sd.wouldfix || []).filter((f) => f.t > cutoff - 24 * H);
return [{ json: { cleared_until: cutoff } }];
