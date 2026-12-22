import { defineHandler } from "void";
import factory from "../src/factory.ts";

/**
 * Every request the factory's own router answers (`POST /webhook`, `POST /run`, `POST /triage`,
 * `GET /sandbox`, and its 404 for anything else), handed to it as the Worker it was written as.
 */
const handle = defineHandler((c) => factory.fetch(c.req.raw, c.env));

export const GET = handle;
export const POST = handle;
