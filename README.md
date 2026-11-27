# oxc-factory

An autonomous software factory for open source projects.

It is built on top of Cloudflare, using the `cf` CLI. `cf` is a local dev dependency, so run it with `vpx cf <command>`.

## Development

- Check everything is ready:

```bash
vp run ready
```

- Run the tests:

```bash
vp run -r test
```

- Build the monorepo:

```bash
vp run -r build
```

- Run the development server:

```bash
vp run dev
```
