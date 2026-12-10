import { describe, expect, it } from "vitest";
import { isNerApparelOrShoe } from "@/galaxus/exports/nerApparelOnly";

const keep = (title: string, sizeRaw: string) => isNerApparelOrShoe({ title, sizeRaw });

describe("isNerApparelOrShoe: garments and shoes that must reach Galaxus", () => {
  it.each([
    ["adidas Kit 3 Stripes 9´´ shorts", "XS"],
    ["adidas Kit 3 Stripes hoodie", "L"],
    ["adidas Kit 3 Stripes sweatshirt", "XL"],
    ["Dare2B Ski Life II jacket", "40"],
    ["Superdry Ski sweatshirt", "2XS"],
    ["Geox Lagorai Grip B A booties", "43"],
    ["Givova Roma tracksuit", "8-10YEARS"],
    ["Hummel Mini CO Regular tracksuit", "68CM"],
    ["Boboli 744016 long sleeve dress", "4YEARS"],
    ["Zippy 3107482501 skirt", "8-9YEARS"],
    ["Bmymoon Bruma swimsuit", "S-M"],
    ["Garcia P263662 cardigan", "14-15YEARS"],
    ["Superdry Essentials SD&CO Cable Jumper sweater", "M"],
    ["Hummel Bambo Long Sleeve Body", "62CM"],
    ["Name it Boat Long Sleeve Body 3 units", "6MONTHS"],
    ["Regatta Orla sleeveless romper", "5-6YEARS"],
    ["Level Beam mittens", "4-5YEARS"],
    ["Ipanema Kirei flip flops", "28-29"],
    ["Havaianas 4149584 flip flops", "35-36"],
    ["Ipanema Elegant sandals", "35-36"],
    ["Ipanema Glam Ring sandals", "41-42"],
    ["Nuvola Bee slippers", "38-39"],
    ["Head Ski Comfort long socks 2 pairs", "43-46"],
    ["Selected Liam Flex Slim Fit blazer", "54"],
    ["Hummel Conquer XY Tex coat", "104CM"],
    ["Kruskis BMX Chainring short sleeve T-shirt", "3XL"],
    ["Santini Viper leg warmers", "XS-S"],
    ["Lurbel Alaska balaclava", "OS"],
    ["Calvin klein LV00QF8518 thong", "2X"],
    ["Nike Air Force 1 Low Retro NYC Rat", "45"],
  ])("keeps %s (%s)", (title, size) => {
    expect(keep(title, size)).toBe(true);
  });
});

describe("isNerApparelOrShoe: accessories and gear that stay off", () => {
  it.each([
    ["Olivia burton OB16GB10 woman watch", "OS"],
    ["Calvin klein 35000058 necklace", "OS"],
    ["Alex and ani Butterfly Plated ring", "OS"],
    ["Dbramante Galaxy S26 Ultra phone case", "OS"],
    ["Karl lagerfeld Klhcp14Mcttr iPhone 14 Plus15 Plus 6.7 Choupette Body phone case", "OS"],
    ["Safta Lightyear pencil case", "OS"],
    ["Acid Pure Universal RILink pannier rack", "26-29´´"],
    ["Casque Abus Hyban 2.0 LED signal glacier", "M(52-58CM)"],
    ["Sorbothane Sorbo Pro insole", "44-45"],
    ["Specialized Body Geometry Internal insole", "49-50"],
    ["Sidas Gel Heel Cups", "42-46"],
    ["GripGrab PACR Windproof Road Toe Covers", "38-39"],
    ["Mikado 5 Spikes Cleats", "36-45"],
    ["Ibili Hella 20L lunch bag", "OS"],
    ["Fresk Raincoat cosmetic bag", "OS"],
    ["Kit Soin du Pied Sidas", "OS"],
    ["Fixation Sacoche de Selle TOPEAK Inner Fixer", "OS"],
    ["Mister tee Kit 3 s ring", "L-XL"],
    ["Selle Fizik Transiro Aeris Short Distance R3 Noir", "135"],
    ["Nici Owl T-Shirt Barcelona 10 cm Keychain", "OS"],
  ])("rejects %s (%s)", (title, size) => {
    expect(keep(title, size)).toBe(false);
  });
});

describe("isNerApparelOrShoe: unchanged behaviour", () => {
  it("keeps backpacks and sunglasses", () => {
    expect(keep("Nike Heritage backpack", "OS")).toBe(true);
    expect(keep("Oakley Holbrook sunglasses", "OS")).toBe(true);
  });
  it("still lets gear win over clothing when the gear noun comes first", () => {
    expect(keep("Selle Fizik Arione T-shirt Kit", "OS")).toBe(false);
  });
});

describe("isNerApparelOrShoe: fashion bags, belts, wallets stay", () => {
  it.each([
    ["Guess Noreen handbag", "OS"],
    ["Pokemon Pikachu wallet", "OS"],
    ["Levi's Batwing belt", "90"],
    ["Eastpak Springer crossbody", "OS"],
    ["Fjällräven Kånken tote bag", "OS"],
    ["Nike Heritage waist bag", "OS"],
    ["Tommy Hilfiger card holder", "OS"],
  ])("keeps %s (%s)", (title, size) => {
    expect(keep(title, size)).toBe(true);
  });
  it.each([
    ["Topeak Aero Wedge saddle bag", "OS"],
    ["Shimano carbon drive belt", "OS"],
  ])("still rejects sport gear %s (%s)", (title, size) => {
    expect(keep(title, size)).toBe(false);
  });
});

describe("isNerApparelOrShoe: sport bags that are worn or carried come back (2026-12-10)", () => {
  it.each([
    ["Wilson padel racket bag", "OS"],
    ["Head Tour Team racket bag", "OS"],
    ["Safta Real Madrid First Kit 24/25 shoe bag", "OS"],
    ["adidas Tiro Primegreen shoe bag 10.75L", "OS"],
    ["Camelbak Crux hydration bag 3L", "OS"],
    ["Nike Brasilia 9.5 duffel bag", "OS"],
    ["Puma Teambag M gym bag", "OS"],
    ["Sailfish Logo Mesh Bag", "OS"],
    ["Tommy hilfiger Emblem Camera bag", "OS"],
    ["Safta Real Madrid 2nd Kit 25/26 Mini 9L 27x33x10 cm backpack", "OS"],
  ])("keeps %s (%s)", (title, size) => {
    expect(keep(title, size)).toBe(true);
  });
  it.each([
    ["Nox AT10 Competition Trolley padel racket bag", "OS"],
    ["Topeak Aero Wedge saddle bag", "OS"],
    ["KLICKfix Sport RackTIme K0269RAGR carrier bag 12L", "OS"],
    ["Burton Wheelie Gig snowboard bag", "OS"],
    ["Lifeventure Holdall wash bag", "OS"],
    ["Sac de Couchage Simond 5° MT900 Marron", "OS"],
    ["Fizik Tool Saddle Bag", "OS"],
    ["Salvimar Krypsis Fins Bag", "OS"],
  ])("still rejects %s (%s)", (title, size) => {
    expect(keep(title, size)).toBe(false);
  });
});
