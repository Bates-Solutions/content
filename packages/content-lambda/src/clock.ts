/** The current time as an ISO timestamp with an offset, as the store's writes take it. */
export type Clock = () => string;

/** The system clock, in UTC. */
export const systemClock: Clock = () => new Date().toISOString();
