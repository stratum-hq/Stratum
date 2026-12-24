# Prisma client fixtures

`src/__tests__/types/prisma-client.ts` compiles the Prisma helpers of this package
against a real generated `PrismaClient`. These fixtures supply that client for
Prisma 7.

The fixtures are in git because `prisma generate` downloads engine binaries on its
first run. Thus a generate step in `npm run typecheck` would need the network.

## Prisma 7

Prisma 7 has two generators, and `prisma-7/schema.prisma` uses both:

- `prisma-client-js` writes declaration files. The fixture keeps
  `client/index.d.ts` and `client/runtime/client.d.ts`.
- `prisma-client` is the default generator in Prisma 7. It writes TypeScript source.
  The fixture keeps the files in `generated/` that `generated/client.ts` imports. It
  omits `browser.ts` and `internal/prismaNamespaceBrowser.ts`.

The Prisma 7 runtime declarations import the package `@prisma/client-runtime-utils`.
`client-runtime-utils/index.d.ts` is a copy of `dist/index.d.ts` from that package.
The files in `generated/` import `@prisma/client/runtime/client`.
`tsconfig.types.json` maps both package names to the fixture files, so the type
test reads the runtime declarations that match the fixture version.

## Regenerate

`prisma generate` copies the runtime from the `@prisma/client` package nearest to
the output directory. In this repository, that package can have a different version
from the fixture. Thus generate the fixture in a temporary project that installs
the same Prisma version as the fixture.

Use version 7.10.0. Prisma 7 has no `--no-engine` flag, because its client needs
no query engine binary. Copy these files into `prisma-7/`:

```bash
mkdir /tmp/prisma-fixture && cd /tmp/prisma-fixture
npm init -y
npm install --ignore-scripts prisma@7.10.0 @prisma/client@7.10.0
cp <repo>/packages/db-adapters/test-fixtures/prisma-7/schema.prisma .
npx prisma generate --schema schema.prisma
F=<repo>/packages/db-adapters/test-fixtures/prisma-7
cp client/index.d.ts $F/client/
cp client/runtime/client.d.ts $F/client/runtime/
cp generated/client.ts generated/commonInputTypes.ts generated/enums.ts generated/models.ts $F/generated/
cp generated/internal/class.ts generated/internal/prismaNamespace.ts $F/generated/internal/
cp generated/models/Order.ts $F/generated/models/
cp node_modules/@prisma/client-runtime-utils/dist/index.d.ts $F/client-runtime-utils/
```

Then commit the changed files. To test a newer Prisma release, change the version in
the commands.
