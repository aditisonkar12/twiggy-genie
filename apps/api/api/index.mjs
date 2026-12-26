// Vercel Function entry (Node.js runtime). Plain JavaScript on purpose: it
// imports the app compiled by our own strict `tsc` build (dist/), so Vercel
// does not recompile the TypeScript with different compiler settings.
// Every path is routed here by vercel.json; Fastify does the routing.
export { default } from '../dist/vercel.js';
