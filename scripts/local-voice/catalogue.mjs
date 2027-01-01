// Only the explicit preparation step needs the built config package.
const { endpoint, loadServerConfig } = await import(
  new URL("../", import.meta.url).pathname.endsWith("/server/")
    ? "@turnpanel/config"
    : "../../packages/config/dist/index.js"
);

const catalogue = endpoint("modelCatalogue", loadServerConfig());
if ("off" in catalogue) {
  console.error(`Local voice downloads disabled (${catalogue.off}). Use offline setup.`);
  process.exit(1);
}
console.log(catalogue.url);
