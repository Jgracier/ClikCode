/** The bounds on what one call carries, in one place: a call's output lines and a sub-agent's child calls. Every
 * producer (activity events), the journal (turn-activities), the terminal's live rows and the detail view cap to these,
 * so a number changed here changes it everywhere -- they once were separate copies that had to be kept equal by hand. */

/** Lines of a call's output an event carries and a turn keeps: more than any row shows, so the renderer chooses what to show. */
export const OUTPUT_LINES = 60;

/** Child calls kept for one sub-agent, in the journal and on screen. */
export const AGENT_CHILDREN_KEPT = 40;
