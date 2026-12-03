import { createHash } from "node:crypto";

// 256 short, distinct, easy to say words, so a code is six words (48 bits) that two people can read to
// each other across a room. The list is part of the pairing protocol; don't reorder it.
const WORDS = (
  "acorn amber anchor apple arrow aspen atlas badge baker basil beach bell birch bison blade bloom boat " +
  "brass brick bridge brook cabin cable camel candle canyon cargo cedar chalk charm cherry cider cliff " +
  "cloud clover cobalt comet copper coral cotton crane creek crown daisy delta denim desert dove dune " +
  "eagle ember fable falcon fern ferry field finch flame flint forest fox frost garden garnet geyser " +
  "ginger glacier globe grain grove harbor hazel heron hill honey island ivory jade jasper juniper " +
  "kayak kettle kite lagoon lamp lantern larch laurel lemon lilac linen lotus lunar maple marble meadow " +
  "mesa mint mist moss mountain nectar nickel north oak oasis olive onyx orchid otter oyster paddle " +
  "pearl pebble pepper pine planet plum pond poppy prairie quartz quill rabbit raven reed ridge river " +
  "robin rocket rose saddle sage sail salmon sand sea shell silver sky slate snow sparrow spruce star " +
  "stone storm summit sun swan thistle thunder tide timber tulip tundra valley velvet violet walnut " +
  "wave willow winter wren yarrow zephyr zinc apricot bamboo beacon bonsai breeze canal cactus clay " +
  "cove dawn dusk elm fjord gale glen hawk iris kelp lark lime lynx mango opal petal quail ripple " +
  "sorrel teal topaz umber vine wheat yew zenith agate birdsong cinder drift flare gust haze isle anvil bagel barley bench bolt cairn carpet chime cobweb compass cricket dagger dinner dolphin donkey drum easel engine feather ferret fiddle flute fossil gadget ginkgo goblet hammer hornet jacket jelly kernel ladder lizard magnet mallet medal mirror muffin nutmeg orbit parcel piano pillow pistol pocket pretzel puddle pumpkin radish ribbon saffron sailor scarf shovel spider sponge tablet teapot ticket tractor turnip wagon walrus whistle window zipper"
).split(" ");

if (WORDS.length < 256 || new Set(WORDS).size !== WORDS.length) {
  throw new Error(
    `The pairing word list must have at least 256 distinct words; it has ${new Set(WORDS).size}.`,
  );
}

/**
 * The 6-word code both screens show during pairing (cluster.md section 2), derived from both public
 * keys and both nonces. A person who sees the same code on both machines knows no one sits between
 * them. The order of the two keys does not matter, so both sides get the same words.
 */
export function pairingCode(keyA: string, keyB: string, nonceA: string, nonceB: string): string {
  const [first, second] = [keyA, keyB].sort();
  const digest = createHash("sha256")
    .update(`turnpanel-pairing-v1\n${first}\n${second}\n${nonceA}\n${nonceB}`)
    .digest();
  return Array.from({ length: 6 }, (_, i) => WORDS[digest[i] as number]).join(" ");
}
