# HTML parser

The server bundles the parse and serialize exports of parse5 8.1.1 with entities 9.0.0. Their MIT licenses are included here. The remote room client does not load this module when submitting a page.

To regenerate from a temporary directory, install these exact npm versions, write an entry.js containing `export {parse, serialize} from "parse5";`, and run `bun build ./entry.js --target=node --outfile ./parse5.mjs` from that directory. Copy the bundle and the two package licenses here. Verify the package paths in the generated comments are relative before committing.
