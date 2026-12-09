/**
 * Shared Dish Nutrition (Calories) & Food Detail Customization Engine
 *
 * Dual-API compatible (Node/Vercel api/* & Cloudflare Workers functions/api/*)
 * zero-dependency module governing:
 * - Accurate category & dish-name calorie estimation (parse / format / guess)
 * - Smart category-aware Food Detail customization defaults (Spice, Sauce/Dip, Ingredients)
 * - Strict normalization & sanitization of dish.detail_options JSONB
 */

export function parseCaloriesNumber(raw) {
  if (raw === null || raw === undefined || raw === '') return null;
  if (typeof raw === 'number') {
    return Number.isFinite(raw) && raw > 0 ? Math.min(9999, Math.round(raw)) : null;
  }
  const match = String(raw).match(/(\d{1,4}(?:\.\d+)?)/);
  if (!match) return null;
  const parsed = Math.round(Number(match[1]));
  if (!Number.isFinite(parsed) || parsed <= 0) return null;
  return Math.min(9999, parsed);
}

export function formatCaloriesValue(numOrRaw, fallbackNum = 260) {
  const parsed = parseCaloriesNumber(numOrRaw);
  const finalVal = parsed !== null ? parsed : Math.max(10, Math.min(9999, Math.round(Number(fallbackNum) || 260)));
  return `${finalVal} kcal`;
}

function getNormalizedDishText(dish) {
  const name = String(dish?.name || '').trim().toLowerCase();
  const cat = String(dish?.category || '').trim().toLowerCase();
  const catName = String(dish?.categoryName || dish?.category_name || '').trim().toLowerCase();
  const desc = String(dish?.desc || dish?.description || '').trim().toLowerCase();
  const diet = String(dish?.diet || '').trim().toLowerCase();
  const comboItems = Array.isArray(dish?.comboItems || dish?.combo_items)
    ? (dish.comboItems || dish.combo_items).map(x => String(x || '').trim()).filter(Boolean)
    : [];
  return { name, cat, catName, desc, diet, comboItems, combined: `${name} ${cat} ${catName}` };
}

export function classifyDishProfile(dish) {
  const { name, cat, catName, comboItems } = getNormalizedDishText(dish);
  const catCombined = `${cat} ${catName}`;

  const isSavoryDish = /\b(chicken|mutton|fish|prawns?|paneer|mushroom|chilli|pepper|masala|tikka|kebab|kabab|biryani|rice|noodles?|shawarma|samosa)\b/i.test(name);

  if (
    dish?.isCombo === true ||
    dish?.is_combo === true ||
    comboItems.length >= 2 ||
    /\bcombo\b/i.test(catCombined) ||
    /\bcombo\b/i.test(name)
  ) {
    return 'combo';
  }

  if (
    !isSavoryDish &&
    (/\b(milkshake|thick\s*shake|shake|cold\s*coffee|butter\s*fruit|chikku|sapota|muskmelon|dry\s*fruit\s*mix|spl\s*dry\s*fruit)\b/i.test(name) ||
      (/(milkshake|shake)/i.test(catCombined) && !/\b(juice|soda|lime|gud\s*bud|ice\s*cream)\b/i.test(name)))
  ) {
    return 'milkshake';
  }

  if (
    !isSavoryDish &&
    (/\b(lassi|dahi\s*malai|buttermilk|chaas)\b/i.test(name) ||
      /\b(lassi|dahi)\b/i.test(catCombined))
  ) {
    return 'lassi_dahi';
  }

  if (
    !isSavoryDish &&
    (/\b(ice\s*cream|sundae|kulfi|cone|gud\s*bud|gulab\s*jamun\s*kheer|choco\s*vanilla|red\s*velvet|french\s*vanilla|real\s*sitaphal|madagascar\s*chocolate|cashew\s*delight|rich\s*vanilla|hula\s*olivia|mango\s*berry|pista\s*chillin|watermelon\s*bubble|cookies\s*&\s*cream|strawberry\s*cheesecake|swiss\s*choco\s*brownie|alphonso\s*mango|creamy\s*butterscotch)\b/i.test(name) ||
      /\b(charms|cones|creamy[\s-]*bliss|kulfi|marvel[\s-]*bars|zero[\s-]*added[\s-]*sugar|ice[\s-]*cream)\b/i.test(catCombined))
  ) {
    return 'ice_cream';
  }

  if (
    !isSavoryDish &&
    (/\b(juice|soda|lime|watermelon|mosambi|orange|pineapple|grapes|katira\s*gound|wood\s*apple|kavit|mojito|lemon)\b/i.test(name) ||
      /\b(fresh[\s-]*juices|seasonal[\s-]*juices)\b/i.test(catCombined))
  ) {
    return 'fresh_juice';
  }

  if (!isSavoryDish && /\b(dessert|sweet|cake|pastry|halwa|gulab\s*jamun|brownie|falooda)\b/i.test(`${name} ${catCombined}`)) {
    return 'dessert_sweet';
  }

  if (
    /\b(roti|naan|parota|parotta|kulcha|roomali|rumali|chapati)\b/i.test(name) ||
    /\b(roti|breads?)\b/i.test(catCombined)
  ) {
    return 'roti_bread';
  }

  if (
    /\b(biryani|fried\s*rice|ghee\s*rice|jeera\s*rice|pulao|mandi|mandhi)\b/i.test(name) ||
    (/\b(biryani|rice)\b/i.test(catCombined) && !/\bgrilled\s*chicken\b/i.test(name))
  ) {
    return 'biryani_rice';
  }

  if (
    /\b(shawarma|roll|noodles?|samosa|burger|sandwich|momos?|fries)\b/i.test(name) ||
    /\b(shawarma|rolls?|noodles?|burger|sandwich|momos?|fries)\b/i.test(catCombined)
  ) {
    return 'shawarma_noodle';
  }

  if (
    /\b(fish|prawns?|apolo|teetar)\b/i.test(name) ||
    /\b(seafood|sea\s*food)\b/i.test(catCombined)
  ) {
    return 'seafood';
  }

  if (
    /\b(alfaham|tandoori|grilled\s*chicken|tikka|kalmi|hariyali|hyderabadi\s*kebab)\b/i.test(name) ||
    /\b(bbq|tandoori)\b/i.test(catCombined)
  ) {
    return 'bbq_tandoori';
  }

  if (
    /\b(kebab|kabab|lollipop|manchurian|chilli|pepper\s*dry|65|555|lemon\s*chicken|schezwan|wings|drumstick|leg\s*piece|stick)\b/i.test(name) ||
    /\b(kabab|kebab|chinese[\s-]*dry|strips|bites)\b/i.test(catCombined)
  ) {
    return 'kebab_dry';
  }

  if (
    /\b(masala|gravy|butter\s*chicken|kassa|kolhapuri|kurma|khurma|kadai|kaddi|methi|dal|palak|paneer|mushroom|alu\s*gobi|baby\s*corn|green\s*peas|tomato\s*fry)\b/i.test(name) ||
    /\b(gravy|gravies|dal|veg[\s-]*gravy|chicken[\s-]*gravy)\b/i.test(catCombined)
  ) {
    return 'gravy';
  }

  return 'savory_other';
}

export function estimateDishCalories(dish) {
  const { name, comboItems } = getNormalizedDishText(dish);
  const profile = classifyDishProfile(dish);

  if (profile === 'combo') {
    if (/\bbig\s*boss\b/i.test(name)) return '3200 kcal';
    if (/\bbig\s*savera\b/i.test(name)) return '2400 kcal';
    if (/\bfull\s*grill\b/i.test(name)) return '1350 kcal';
    if (/\b(mandhi|mandi)\b/i.test(name)) return '1150 kcal';
    if (/\b(alfaham|tandoori)\b/i.test(name)) return '980 kcal';
    if (comboItems.length >= 2) {
      return `${Math.min(3400, Math.max(720, 440 + comboItems.length * 290))} kcal`;
    }
    return '860 kcal';
  }

  if (profile === 'fresh_juice') {
    if (/\b(lemon\s*juice|blue\s*lime)\b/i.test(name)) return '95 kcal';
    if (/\blemon\s*soda\b/i.test(name)) return '110 kcal';
    if (/\bwatermelon\b/i.test(name)) return '110 kcal';
    if (/\b(mosambi|orange)\b/i.test(name)) return '130 kcal';
    if (/\bblueberry\s*soda\b/i.test(name)) return '135 kcal';
    if (/\bkatira\b.*\bspecial\b/i.test(name)) return '210 kcal';
    if (/\bkatira\b/i.test(name)) return '165 kcal';
    if (/\b(pineapple|grapes|wood\s*apple|kavit)\b/i.test(name)) return '150 kcal';
    return '135 kcal';
  }

  if (profile === 'lassi_dahi') {
    if (/\bdahi\s*malai\b/i.test(name)) return '310 kcal';
    if (/\b(badam|pista)\b/i.test(name)) return '290 kcal';
    if (/\bmango\b/i.test(name)) return '250 kcal';
    return '220 kcal';
  }

  if (profile === 'milkshake') {
    if (/\bgud\s*bud\b/i.test(name)) return '460 kcal';
    if (/\b(dry\s*fruit|spl\s*dry)\b/i.test(name)) return '420 kcal';
    if (/\boreo\b/i.test(name)) return '390 kcal';
    if (/\b(anjeer|badam|pista)\b/i.test(name)) return '370 kcal';
    if (/\b(chocolate|butterscotch)\b/i.test(name)) return '340 kcal';
    if (/\bbutter\s*fruit\b/i.test(name)) return '320 kcal';
    if (/\bmango\b/i.test(name)) return '290 kcal';
    if (/\bcold\s*coffee\b/i.test(name)) return '240 kcal';
    if (/\b(chikku|sapota|muskmelon|apple|anar|kiwi|lychee|strawberry|blueberry|dragon\s*fruit|rose)\b/i.test(name)) return '260 kcal';
    return '280 kcal';
  }

  if (profile === 'ice_cream') {
    if (/\bgud\s*bud\b/i.test(name)) return '460 kcal';
    if (/\b(rich\s*vanilla|cashew\s*delight)\b/i.test(name)) {
      return /\bcashew\b/i.test(name) ? '170 kcal' : '140 kcal';
    }
    if (/\bwatermelon\s*bubble\b/i.test(name)) return '150 kcal';
    if (/\b(mango\s*berry|hula\s*olivia)\b/i.test(name)) return '180 kcal';
    if (/\bpista\s*chillin\b/i.test(name)) return '200 kcal';
    if (/\blychee\b/i.test(name)) return '175 kcal';
    if (/\b(chocolate|choco\s*vanilla|red\s*velvet)\b/i.test(name) && !/\bbrownie|sundae|cone\b/i.test(name)) return '220 kcal';
    if (/\b(kulfi|shahi\s*pista)\b/i.test(name)) return '240 kcal';
    if (/\b(gulab\s*jamun\s*kheer)\b/i.test(name)) return '360 kcal';
    if (/\b(brownie|sundae)\b/i.test(name)) return '340 kcal';
    if (/\b(cheesecake|cookies\s*&\s*cream)\b/i.test(name)) return '290 kcal';
    if (/\b(french\s*vanilla|alphonso\s*mango|real\s*sitaphal)\b/i.test(name)) return '230 kcal';
    if (/\bbutterscotch\b/i.test(name)) return '260 kcal';
    return '240 kcal';
  }

  if (profile === 'dessert_sweet') {
    return '310 kcal';
  }

  if (profile === 'roti_bread') {
    if (/\b(roomali|rumali)\b/i.test(name)) return '120 kcal';
    if (/\btandoori\s*roti\b/i.test(name)) return '140 kcal';
    if (/\btandoori\s*butter\s*roti\b/i.test(name)) return '180 kcal';
    if (/\b(kerala|ceylon)\s*parot/i.test(name)) return '300 kcal';
    if (/\b(butter\s*naan|butter\s*kulcha|garlic\s*naan)\b/i.test(name)) return '240 kcal';
    return '200 kcal';
  }

  if (profile === 'biryani_rice') {
    if (/\bjeera\s*rice\b/i.test(name)) return '340 kcal';
    if (/\bveg\s*fried\s*rice\b/i.test(name)) return '410 kcal';
    if (/\bghee\s*rice\b/i.test(name)) return '440 kcal';
    if (/\begg\s*fried\s*rice\b/i.test(name)) return '470 kcal';
    if (/\bbiryani\s*rice\b.*\bkebab\b/i.test(name)) return '690 kcal';
    if (/\bbiryani\s*rice\b/i.test(name)) return '480 kcal';
    if (/\bchicken\s*fried\s*rice\b/i.test(name)) return '540 kcal';
    if (/\bchicken\s*biryani\b/i.test(name)) return '620 kcal';
    return '520 kcal';
  }

  if (profile === 'shawarma_noodle') {
    if (/\bveg\s*samosa\b/i.test(name)) return '180 kcal';
    if (/\bchicken\s*samosa\b/i.test(name)) return '220 kcal';
    if (/\bveg\s*noodles\b/i.test(name)) return '390 kcal';
    if (/\begg\s*noodles\b/i.test(name)) return '450 kcal';
    if (/\bchicken\s*noodles\b/i.test(name)) return '510 kcal';
    if (/\bjumbo\s*shawarma\b|\bshawarma\s*plate\b/i.test(name)) return '580 kcal';
    if (/\bshawarma\s*special\b/i.test(name)) return '490 kcal';
    if (/\bshawarma\b/i.test(name)) return '420 kcal';
    return '440 kcal';
  }

  if (profile === 'seafood') {
    if (/\b(prawns|apolo\s*fish|fish\s*tikka)\b/i.test(name)) return '340 kcal';
    if (/\b(fish\s*masala|prawns\s*masala)\b/i.test(name)) return '410 kcal';
    return '360 kcal';
  }

  if (profile === 'bbq_tandoori') {
    if (/\b(alfaham|tandoori\s*chicken|grilled\s*chicken)\b/i.test(name)) return '540 kcal';
    if (/\b(tandoori\s*masala)\b/i.test(name)) return '510 kcal';
    if (/\b(kalmi|teetar)\b/i.test(name)) return '360 kcal';
    return '420 kcal';
  }

  if (profile === 'kebab_dry') {
    if (/\b(leg\s*piece|stick)\b/i.test(name)) return '260 kcal';
    if (/\b(wings|drumstick)\b/i.test(name)) return '340 kcal';
    if (/\bpaneer\s*65\b|\bmushroom\b/i.test(name)) return '380 kcal';
    if (/\b(lemon\s*chicken|pepper\s*chicken)\b/i.test(name)) return '420 kcal';
    return '450 kcal';
  }

  if (profile === 'gravy') {
    if (/\b(dal|tomato\s*fry)\b/i.test(name)) return '270 kcal';
    if (/\b(alu\s*gobi|green\s*peas|veg\s*kurma|kadai\s*veg|baby\s*corn)\b/i.test(name)) return '310 kcal';
    if (/\bmushroom\b/i.test(name)) return '330 kcal';
    if (/\b(palak\s*paneer|kadai\s*paneer)\b/i.test(name)) return '390 kcal';
    if (/\bpaneer\s*butter\s*masala\b/i.test(name)) return '440 kcal';
    if (/\bbutter\s*chicken\b/i.test(name)) return '540 kcal';
    if (/\b(chicken\s*kurma|hyderabadi)\b/i.test(name)) return '500 kcal';
    return '450 kcal';
  }

  return '420 kcal';
}

function buildSmartIngredientsForDish(dish, profile) {
  const { name, catCombined, diet } = (() => {
    const info = getNormalizedDishText(dish);
    return { ...info, catCombined: `${info.cat} ${info.catName}` };
  })();

  if (profile === 'fresh_juice') {
    const fruitLabel = /\bwatermelon\b/i.test(name)
      ? 'Fresh Sweet Watermelon'
      : (/\bmosambi\b/i.test(name)
          ? 'Fresh Pressed Mosambi'
          : (/\borange\b/i.test(name)
              ? 'Juicy Nagpur Oranges'
              : (/\bpineapple\b/i.test(name)
                  ? 'Ripe Golden Pineapple'
                  : (/\bgrapes\b/i.test(name)
                      ? 'Fresh Black Grapes'
                      : (/\bkavit|wood\s*apple\b/i.test(name)
                          ? 'Fresh Wood Apple (Kavit)'
                          : (/\bkatira\b/i.test(name)
                              ? 'Cooling Gond Katira & Sabja'
                              : (/\bblueberry\b/i.test(name)
                                  ? 'Blueberry Compote & Fizz'
                                  : 'Fresh Pressed Citrus & Mint')))))));
    return [fruitLabel, 'Served Ice-Chilled', 'Prepared Fresh to Order'];
  }

  if (profile === 'lassi_dahi') {
    const extra = /\bmango\b/i.test(name)
      ? 'Alphonso Mango Pulp'
      : (/\bbadam\b/i.test(name)
          ? 'Roasted Almond Slivers'
          : (/\bpista\b/i.test(name)
              ? 'Crushed Pistachios & Cardamom'
              : (/\brose\b/i.test(name)
                  ? 'Fragrant Rose Syrup'
                  : (/\bstrawberry\b/i.test(name)
                      ? 'Sweet Strawberry Crush'
                      : (/\bdahi\s*malai\b/i.test(name)
                          ? 'Thick Malai Cream Layer'
                          : 'Light Cardamom & Sugar')))));
    return ['Thick Cultured Curd', extra, 'Churned Fresh & Chilled'];
  }

  if (profile === 'milkshake') {
    const baseFruit = /\bchikku|sapota\b/i.test(name)
      ? 'Fresh Ripe Chikku (Sapota)'
      : (/\banar|pomegranate\b/i.test(name)
          ? 'Fresh Pomegranate Pearls'
          : (/\banjeer\b/i.test(name)
              ? 'Rich Dried Figs (Anjeer)'
              : (/\bmuskmelon\b/i.test(name)
                  ? 'Sweet Ripe Muskmelon'
                  : (/\bbutter\s*fruit\b/i.test(name)
                      ? 'Creamy Fresh Avocado'
                      : (/\boreo\b/i.test(name)
                          ? 'Crushed Oreo Cookies'
                          : (/\bcold\s*coffee\b/i.test(name)
                              ? 'Fresh Brewed Coffee Shot'
                              : (/\bdry\s*fruit\b/i.test(name)
                                  ? 'Cashews, Almonds & Dates'
                                  : (/\bgud\s*bud\b/i.test(name)
                                      ? 'Layered Ice Cream, Fruits & Nuts'
                                      : `${String(dish?.name || 'Fresh Fruit').replace(/\s*milkshake\s*/i, '').trim() || 'Fresh Fruit'} Blend`))))))));
    return [baseFruit, 'Chilled Creamy Milk', 'Blended Smooth to Order'];
  }

  if (profile === 'ice_cream') {
    const tags = ['Rich Dairy Cream'];
    if (/zero[\s-]*added[\s-]*sugar/i.test(catCombined)) {
      tags.push('Zero Added Sugar');
    } else if (/\bbrownie|choco|chocolate|oreo|cookies\b/i.test(name)) {
      tags.push('Rich Belgian Cocoa & Fudge');
    } else if (/\bmango|sitaphal|lychee|strawberry|watermelon\b/i.test(name)) {
      tags.push('Real Fruit Pulp Infusion');
    } else if (/\bpista|cashew|kulfi\b/i.test(name)) {
      tags.push('Roasted Nuts & Cardamom');
    } else {
      tags.push('Silky Artisan Churn');
    }
    tags.push('Served Deep-Chilled');
    return tags;
  }

  if (profile === 'dessert_sweet') {
    return ['Rich Dairy & Sugar Craft', 'Aromatic Cardamom & Nuts', 'Freshly Prepared Dessert'];
  }

  if (profile === 'roti_bread') {
    const tags = ['Fresh Wheat / Maida Dough', /\btandoori|naan|kulcha\b/i.test(name) ? 'Clay Tandoor Baked' : 'Layered Flaky Tawa Grill'];
    if (/\bbutter\b/i.test(name)) tags.push('Brushed with Desi Butter');
    else if (/\bgarlic\b/i.test(name)) tags.push('Roasted Garlic & Coriander');
    else tags.push('Served Piping Hot');
    return tags;
  }

  if (profile === 'seafood') {
    return ['Fresh Coastal Catch', 'Roasted Coastal Spices & Curry Leaves', 'Prepared Fresh to Order'];
  }

  if (profile === 'biryani_rice') {
    if (/\bveg\s*fried\s*rice|jeera\s*rice|ghee\s*rice\b/i.test(name)) {
      return [
        'Aged Long-Grain Basmati',
        /\bghee\b/i.test(name) ? 'Pure Desi Ghee & Cashews' : (/\bjeera\b/i.test(name) ? 'Roasted Cumin Tempering' : 'Fresh Wok-Tossed Vegetables'),
        'Aromatic Whole Spices'
      ];
    }
    if (/\begg\b/i.test(name)) {
      return ['Aged Long-Grain Basmati', 'Farm-Fresh Scrambled Eggs', 'Spring Onion & Wok Soy'];
    }
    return ['Aged Long-Grain Basmati', 'Succulent Chicken & Saffron', 'Slow-Steamed House Spices'];
  }

  if (profile === 'gravy') {
    const isVeg = diet === 'veg' || /\b(paneer|mushroom|dal|alu|gobi|veg|palak|peas|tomato|baby\s*corn)\b/i.test(name);
    if (isVeg) {
      return [
        /\bpaneer\b/i.test(name) ? 'Fresh Soft Malai Paneer' : (/\bmushroom\b/i.test(name) ? 'Fresh Button Mushrooms' : (/\bdal\b/i.test(name) ? 'Slow-Simmered Lentils & Ghee' : 'Garden-Fresh Vegetables')),
        'Rich Onion-Tomato Gravy',
        'Aromatic Roasted Spices'
      ];
    }
    return ['Tender Boneless / Bone-In Chicken', 'Slow-Simmered Masala Gravy', 'Fresh Ginger, Garlic & Spices'];
  }

  if (profile === 'shawarma_noodle') {
    if (/\bveg\b/i.test(name)) {
      return ['Crisp Garden Vegetables', 'House Herb Seasoning', 'Prepared Fresh to Order'];
    }
    if (/\begg\b/i.test(name)) {
      return ['Farm-Fresh Eggs', 'Wok-Tossed Noodles & Veggies', 'Aromatic Soy & Pepper'];
    }
    if (/\bshawarma\b/i.test(name)) {
      return ['Rotisserie Spiced Chicken', 'Creamy Garlic Toum & Pickles', 'Freshly Wrapped to Order'];
    }
    return ['Seasoned Chicken & Noodles', 'Fresh Cabbage, Carrot & Peppers', 'High-Flame Wok Tossed'];
  }

  if (profile === 'bbq_tandoori') {
    return ['Tender Farm-Fresh Chicken', 'Yogurt, Lemon & Smokey Charcoal Marinade', 'Fire-Grilled Fresh to Order'];
  }

  if (profile === 'kebab_dry') {
    if (/\bpaneer|mushroom\b/i.test(name)) {
      return [/\bpaneer\b/i.test(name) ? 'Crisp Golden Paneer' : 'Crisp Button Mushrooms', 'Wok-Tossed Spices & Curry Leaves', 'Freshly Prepared'];
    }
    return ['Tender Marinated Chicken', 'Signature House Spice Blend', 'Crisp Fried / Roasted Fresh'];
  }

  if (profile === 'combo') {
    return ['Curated Multi-Dish Feast', 'Freshly Cooked Savera Specialties', 'Packed Hot for Sharing'];
  }

  return ['Fresh Quality Ingredients', 'Signature Savera Seasoning', 'Prepared Fresh to Order'];
}

export function getDefaultDetailPresetForDish(dish) {
  const { name } = getNormalizedDishText(dish);
  const profile = classifyDishProfile(dish);
  const ingredients = buildSmartIngredientsForDish(dish, profile);

  if (
    profile === 'fresh_juice' ||
    profile === 'lassi_dahi' ||
    profile === 'milkshake' ||
    profile === 'ice_cream' ||
    profile === 'dessert_sweet'
  ) {
    return {
      profile,
      showSpice: false,
      spiceLabel: 'Spice Level',
      spices: [],
      showSauce: false,
      sauceLabel: 'Complimentary Sauce / Dip',
      sauces: [],
      showIngredients: true,
      ingredients
    };
  }

  if (profile === 'roti_bread') {
    return {
      profile,
      showSpice: false,
      spiceLabel: 'Spice Level',
      spices: [],
      showSauce: false,
      sauceLabel: 'Complimentary Sauce / Dip',
      sauces: [],
      showIngredients: true,
      ingredients
    };
  }

  if (profile === 'biryani_rice') {
    const isPlainRice = /\b(jeera\s*rice|ghee\s*rice|biryani\s*rice)\b/i.test(name) && !/\bkebab\b/i.test(name);
    return {
      profile,
      showSpice: !isPlainRice,
      spiceLabel: 'Spice Level',
      spices: isPlainRice ? [] : ['Mild Classic', 'Medium Masala 🌶️', 'Extra Spicy 🔥'],
      showSauce: true,
      sauceLabel: 'Accompaniment',
      sauces: isPlainRice ? ['Onion Raita', 'Salan Gravy', 'No Extra Side'] : ['Cooling Onion Raita', 'Mirchi Ka Salan', 'Mint Chutney'],
      showIngredients: true,
      ingredients
    };
  }

  if (profile === 'shawarma_noodle') {
    const isNoodle = /\bnoodles?\b/i.test(name);
    const isSamosa = /\bsamosa\b/i.test(name);
    return {
      profile,
      showSpice: true,
      spiceLabel: 'Spice Level',
      spices: ['Mild Classic', 'Zesty Medium 🌶️', 'Hot Spicy 🔥'],
      showSauce: true,
      sauceLabel: 'Complimentary Sauce / Dip',
      sauces: isNoodle
        ? ['Red Chili Sauce', 'Tomato Ketchup', 'Schezwan Dip']
        : (isSamosa
            ? ['Mint Chutney', 'Tamarind Sweet Chutney', 'Tomato Ketchup']
            : ['Creamy Garlic Toum', 'Mint Mayo', 'Spicy Chili Sauce']),
      showIngredients: true,
      ingredients
    };
  }

  if (profile === 'gravy') {
    return {
      profile,
      showSpice: true,
      spiceLabel: 'Spice Level',
      spices: ['Mild Rich', 'Medium Masala 🌶️', 'Desi Spicy 🔥'],
      showSauce: false,
      sauceLabel: 'Complimentary Sauce / Dip',
      sauces: [],
      showIngredients: true,
      ingredients
    };
  }

  if (profile === 'seafood') {
    return {
      profile,
      showSpice: true,
      spiceLabel: 'Spice Level',
      spices: ['Mild Coastal', 'Medium Pepper 🌶️', 'Fiery Roast 🔥'],
      showSauce: true,
      sauceLabel: 'Complimentary Dip',
      sauces: ['Mint Chutney', 'Garlic Mayo', 'Lemon & Onion Ring'],
      showIngredients: true,
      ingredients
    };
  }

  // bbq_tandoori, kebab_dry, combo, savory_other
  return {
    profile,
    showSpice: true,
    spiceLabel: 'Spice Level',
    spices: ['Mild Classic', 'Zesty Medium 🌶️', 'Hot Fire 🔥'],
    showSauce: true,
    sauceLabel: 'Complimentary Sauce / Dip',
    sauces: ['Mint Chutney', 'Creamy Garlic Mayo', 'Red Chili Dip'],
    showIngredients: true,
    ingredients
  };
}

function sanitizeOptionPillsList(rawList, maxItems = 8, maxLen = 48) {
  let list = [];
  if (Array.isArray(rawList)) {
    list = rawList;
  } else if (typeof rawList === 'string') {
    list = rawList.split(',');
  }
  const seen = new Set();
  const out = [];
  for (const item of list) {
    const clean = String(item ?? '').replace(/\s+/g, ' ').trim().slice(0, maxLen);
    if (!clean) continue;
    const key = clean.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(clean);
    if (out.length >= maxItems) break;
  }
  return out;
}

function normalizeTriStateFlag(raw) {
  if (raw === true || raw === 'true' || raw === 'show') return true;
  if (raw === false || raw === 'false' || raw === 'hide') return false;
  return null;
}

export function normalizeDetailOptions(rawInput) {
  if (!rawInput) return null;
  let parsed = rawInput;
  if (typeof parsed === 'string') {
    const trimmed = parsed.trim();
    if (!trimmed || trimmed === 'null') return null;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      return null;
    }
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;

  const showSpice = normalizeTriStateFlag(parsed.showSpice ?? parsed.show_spice);
  const spiceLabel = String(parsed.spiceLabel ?? parsed.spice_label ?? '').replace(/\s+/g, ' ').trim().slice(0, 50);
  const spiceOptions = sanitizeOptionPillsList(parsed.spiceOptions ?? parsed.spice_options, 8, 44);

  const showSauce = normalizeTriStateFlag(parsed.showSauce ?? parsed.show_sauce);
  const sauceLabel = String(parsed.sauceLabel ?? parsed.sauce_label ?? '').replace(/\s+/g, ' ').trim().slice(0, 50);
  const sauceOptions = sanitizeOptionPillsList(parsed.sauceOptions ?? parsed.sauce_options, 8, 44);

  const showIngredients = normalizeTriStateFlag(parsed.showIngredients ?? parsed.show_ingredients);
  const ingredients = sanitizeOptionPillsList(parsed.ingredients, 10, 60);

  if (
    showSpice === null &&
    showSauce === null &&
    showIngredients === null &&
    !spiceLabel &&
    !sauceLabel &&
    spiceOptions.length === 0 &&
    sauceOptions.length === 0 &&
    ingredients.length === 0
  ) {
    return null;
  }

  return {
    ...(showSpice !== null ? { showSpice } : {}),
    ...(spiceLabel ? { spiceLabel } : {}),
    ...(spiceOptions.length > 0 ? { spiceOptions } : {}),
    ...(showSauce !== null ? { showSauce } : {}),
    ...(sauceLabel ? { sauceLabel } : {}),
    ...(sauceOptions.length > 0 ? { sauceOptions } : {}),
    ...(showIngredients !== null ? { showIngredients } : {}),
    ...(ingredients.length > 0 ? { ingredients } : {})
  };
}

export function resolveDishDetailPresentation(dish) {
  const safeDish = (dish && typeof dish === 'object') ? dish : {};
  const preset = getDefaultDetailPresetForDish(safeDish);
  const opts = normalizeDetailOptions(safeDish.detailOptions ?? safeDish.detail_options);

  const showSpice = (opts && typeof opts.showSpice === 'boolean') ? opts.showSpice : preset.showSpice;
  const spiceLabel = (opts && opts.spiceLabel) ? opts.spiceLabel : preset.spiceLabel;
  const fallbackSpiceList = preset.spices.length > 0
    ? preset.spices
    : ['Regular', 'Light / Mild', 'Extra'];
  const spices = showSpice
    ? ((opts && Array.isArray(opts.spiceOptions) && opts.spiceOptions.length > 0)
        ? opts.spiceOptions
        : fallbackSpiceList)
    : [];

  const showSauce = (opts && typeof opts.showSauce === 'boolean') ? opts.showSauce : preset.showSauce;
  const sauceLabel = (opts && opts.sauceLabel) ? opts.sauceLabel : preset.sauceLabel;
  const fallbackSauceList = preset.sauces.length > 0
    ? preset.sauces
    : ['Mint Chutney', 'Garlic Mayo', 'None'];
  const sauces = showSauce
    ? ((opts && Array.isArray(opts.sauceOptions) && opts.sauceOptions.length > 0)
        ? opts.sauceOptions
        : fallbackSauceList)
    : [];

  const showIngredients = (opts && typeof opts.showIngredients === 'boolean')
    ? opts.showIngredients
    : preset.showIngredients;
  const dishRawIngredients = Array.isArray(safeDish.ingredients) ? safeDish.ingredients : [];
  const ingredients = showIngredients
    ? ((opts && Array.isArray(opts.ingredients) && opts.ingredients.length > 0)
        ? opts.ingredients
        : (dishRawIngredients.length > 0 ? dishRawIngredients : preset.ingredients))
    : [];

  const rawCalories = String(safeDish.calories || '').trim();
  const calories = rawCalories || estimateDishCalories(safeDish);

  return {
    profile: preset.profile,
    calories,
    showSpice,
    spiceLabel,
    spices,
    showSauce,
    sauceLabel,
    sauces,
    showIngredients,
    ingredients
  };
}
