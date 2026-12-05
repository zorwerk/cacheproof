/**
 * The one place the version is written down.
 *
 * It used to be a literal in cli.ts with four more copies in the gateway, which is how
 * the banner came to introduce itself as "v0.2.0" for three releases — 0.3.0, 0.3.1 and
 * 0.3.2 all shipped a gateway that named the wrong version, while 0.2.0's own banner
 * was correct for it. Every
 * consumer imports this, and `npm test` asserts it equals package.json and that no other
 * file under src/ carries a version literal.
 */
export const VERSION = "0.3.4";
