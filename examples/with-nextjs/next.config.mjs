// Keep these packages outside the Next.js bundle. @stratum-hq/lib reads its
// migration files from its own directory. @stratum-hq/db-adapters imports
// drizzle-orm, an optional peer that the bundler cannot find when the
// application does not install it. One copy of @stratum-hq/sdk holds the
// tenant context for the application and for the library.
const nextConfig = {
  serverExternalPackages: ["@stratum-hq/lib", "@stratum-hq/db-adapters", "@stratum-hq/sdk"],
};

export default nextConfig;
