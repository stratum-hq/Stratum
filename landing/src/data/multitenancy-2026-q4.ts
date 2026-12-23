/**
 * Chart series for the post "The State of Multi-Tenancy in Node.js, Winter 2026".
 *
 * Each series has 6 values, July to December. `prior` is 2025 and `current` is
 * 2026. December covers the 1st to the 22nd in both years. The numbers are copied
 * from public/data/multitenancy-2026-q4/monthly_new_packages.csv.
 */

export const months = ['Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

export const priorLabel = 'Jul to Dec 22, 2025';
export const currentLabel = 'Jul to Dec 22, 2026';

export const newCorePackages = {
  prior: [20, 22, 25, 43, 57, 42],
  current: [190, 139, 159, 131, 122, 144],
};
