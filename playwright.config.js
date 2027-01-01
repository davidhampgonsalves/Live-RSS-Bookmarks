const { defineConfig } = require("@playwright/test");

module.exports = defineConfig({
  testDir: "tests",
  timeout: 30000,
  expect: { timeout: 10000 },
  fullyParallel: true,
  reporter: "list",
});
