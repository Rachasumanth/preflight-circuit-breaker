/** Registry of results produced by preflight() in this process. The signer refuses anything not in it. */
const issued = new WeakSet<object>();
export const markEngineIssued = (r: object) => void issued.add(r);
export const isEngineIssued = (r: object) => issued.has(r);
