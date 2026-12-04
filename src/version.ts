/**
 * The one place the version is written down.
 *
 * It used to be a literal in cli.ts with four more copies in the gateway, which is how
 * the banner came to introduce a 0.3.2 install as "v0.2.0" for two releases. Every
 * consumer imports this, and `npm test` asserts it equals package.json and that no other
 * file under src/ carries a version literal.
 */
export const VERSION = "0.3.2";
