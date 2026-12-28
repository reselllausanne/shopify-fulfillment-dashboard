import { describe, expect, it } from "vitest";
import {
  buildSwissPostRecipient,
  buildSwissPostRecipientFromGalaxusOrder,
  buildSwissPostRecipientNameFields,
  galaxusEndCustomerDisplayName,
  sanitizeStreetForSwissPost,
  sanitizeSwissPostName,
  splitSwissPostStreetAccessNote,
} from "@/lib/swissPostRecipient";

describe("sanitizeSwissPostName", () => {
  it("strips brackets / commas rejected by Swiss Post name Pattern", () => {
    expect(sanitizeSwissPostName("Hitachi Energy Ltd, CHPGS [Dietlikon SV/2657]")).toBe(
      "Hitachi Energy Ltd CHPGS Dietlikon SV/2657"
    );
  });

  it("keeps letters, numbers, spaces and . - / ' ’", () => {
    expect(sanitizeSwissPostName("O'Brien-Müller 3/4 Inc.")).toBe("O'Brien-Müller 3/4 Inc.");
  });
});

describe("company name1 pattern-safety (regression: Galaxus DD label)", () => {
  it("business name1 drops brackets/commas and stays within 35 chars", () => {
    const fields = buildSwissPostRecipientNameFields({
      company: "Hitachi Energy Ltd, CHPGS [Dietlikon SV/2657]",
      customerType: "company",
    });
    expect(fields.name1).not.toMatch(/[\[\],]/);
    expect(fields.name1.length).toBeLessThanOrEqual(35);
    expect(fields.name1).toBe("Hitachi Energy Ltd CHPGS Dietlikon");
  });
});

describe("buildSwissPostRecipientNameFields", () => {
  it("particulier: splits first/last + personallyAddressed true", () => {
    expect(
      buildSwissPostRecipientNameFields({
        personName: "Hans Muster",
        customerType: "private_customer",
      })
    ).toEqual({
      personallyAddressed: true,
      name1: "Muster",
      firstName: "Hans",
      name2: null,
      name3: null,
    });
  });

  it("particulier: uses explicit first/last", () => {
    expect(
      buildSwissPostRecipientNameFields({
        firstName: "Melanie",
        lastName: "Steiner",
        customerType: "private_customer",
      })
    ).toEqual({
      personallyAddressed: true,
      name1: "Steiner",
      firstName: "Melanie",
      name2: null,
      name3: null,
    });
  });

  it("professionnel: company first, contact in name2, personallyAddressed false", () => {
    expect(
      buildSwissPostRecipientNameFields({
        company: "Digitec Galaxus AG",
        personName: "M. Haller",
        customerType: "company",
      })
    ).toEqual({
      personallyAddressed: false,
      name1: "Digitec Galaxus AG",
      firstName: null,
      name2: "M. Haller",
      name3: null,
    });
  });

  it("professionnel: Shopify company + customer full name always on label", () => {
    expect(
      buildSwissPostRecipientNameFields({
        company: "Meier AG",
        personName: "Hans Meier",
        firstName: "Hans",
        lastName: "Meier",
      })
    ).toEqual({
      personallyAddressed: false,
      name1: "Meier AG",
      firstName: null,
      name2: "Hans Meier",
      name3: null,
    });
  });

  it("professionnel: AG heuristic without customerType", () => {
    expect(
      buildSwissPostRecipientNameFields({
        personName: "Solutions Manzinali SA",
      })
    ).toMatchObject({
      personallyAddressed: false,
      name1: "Solutions Manzinali SA",
      firstName: null,
    });
  });

  it("private_customer wins over AG-looking name", () => {
    // Rare edge: force private even if suffix present
    expect(
      buildSwissPostRecipientNameFields({
        personName: "Hans Muster",
        customerType: "private_customer",
      }).personallyAddressed
    ).toBe(true);
  });
});

describe("galaxusEndCustomerDisplayName", () => {
  it("Digitec placeholder + referencePerson → end customer name", () => {
    expect(
      galaxusEndCustomerDisplayName({
        recipientName: "Digitec Galaxus AG",
        customerName: "Digitec Galaxus AG",
        referencePerson: "Kees Engelbarts",
      })
    ).toBe("Kees Engelbarts");
  });

  it("real customerName without placeholder → customerName", () => {
    expect(
      galaxusEndCustomerDisplayName({
        recipientName: "Digitec Galaxus AG",
        customerName: "Anna Keller",
        referencePerson: null,
      })
    ).toBe("Anna Keller");
  });
});

describe("buildSwissPostRecipientFromGalaxusOrder", () => {
  it("company + Digitec placeholder + real referencePerson → person on label (not Digitec)", () => {
    const recipient = buildSwissPostRecipientFromGalaxusOrder({
      recipientName: "Digitec Galaxus AG",
      recipientAddress1: "Rue de la Pierre-à-Mazel 10",
      recipientPostalCode: "2000",
      recipientCity: "Neuchâtel",
      recipientCountryCode: "CH",
      customerName: "Digitec Galaxus AG",
      referencePerson: "Sergen Olivier Tarabbia",
      customerType: "company",
    });
    expect(recipient.personallyAddressed).toBe(true);
    expect(recipient.firstName).toBe("Sergen");
    expect(recipient.name1).toBe("Olivier Tarabbia");
    expect(recipient.name1).not.toMatch(/digitec|galaxus/i);
  });

  it("company + Digitec + Dock facility code → Digitec stays name1", () => {
    const recipient = buildSwissPostRecipientFromGalaxusOrder({
      recipientName: "Digitec Galaxus AG",
      recipientAddress1: "Ferroring 23",
      recipientPostalCode: "5612",
      recipientCity: "Villmergen",
      recipientCountryCode: "CH",
      referencePerson: "Dock A19",
      customerType: "company",
    });
    expect(recipient.personallyAddressed).toBe(false);
    expect(recipient.name1).toBe("Digitec Galaxus AG");
    expect(recipient.name2).toBe("Dock A19");
  });

  it("company + referencePerson → business layout", () => {
    const recipient = buildSwissPostRecipientFromGalaxusOrder({
      recipientName: "Digitec Galaxus AG",
      recipientAddress1: "Ferroring 23",
      recipientPostalCode: "5612",
      recipientCity: "Villmergen",
      recipientCountryCode: "CH",
      referencePerson: "Dock A19",
      customerType: "company",
    });
    expect(recipient.personallyAddressed).toBe(false);
    expect(recipient.name1).toBe("Digitec Galaxus AG");
    expect(recipient.name2).toBe("Dock A19");
    expect(recipient.firstName).toBeNull();
    expect(recipient.street).toBe("Ferroring 23");
  });

  it("private_customer → person layout with name always present", () => {
    const recipient = buildSwissPostRecipientFromGalaxusOrder({
      recipientName: "Anna Keller",
      recipientAddress1: "Bahnhofstrasse 1",
      recipientPostalCode: "8001",
      recipientCity: "Zürich",
      recipientCountryCode: "CH",
      customerType: "private_customer",
    });
    expect(recipient.personallyAddressed).toBe(true);
    expect(recipient.firstName).toBe("Anna");
    expect(recipient.name1).toBe("Keller");
  });

  it("private_customer + Digitec recipientName + FR street with comma (order 201475265)", () => {
    const recipient = buildSwissPostRecipientFromGalaxusOrder({
      recipientName: "Digitec Galaxus AG",
      recipientAddress1: "11, rue des Eaux-Vives",
      recipientPostalCode: "1207",
      recipientCity: "Genève",
      recipientCountryCode: "CH",
      customerName: "Digitec Galaxus AG",
      referencePerson: "Kees Engelbarts",
      customerType: "private_customer",
    });
    expect(recipient.personallyAddressed).toBe(true);
    expect(recipient.firstName).toBe("Kees");
    expect(recipient.name1).toBe("Engelbarts");
    expect(recipient.street).toBe("11 rue des Eaux-Vives");
    expect(recipient.zip).toBe("1207");
    expect(recipient.city).toBe("Genève");
  });
});

describe("sanitizeStreetForSwissPost", () => {
  it("keeps French number-comma-street addresses intact", () => {
    expect(sanitizeStreetForSwissPost("11, rue des Eaux-Vives")).toBe("11 rue des Eaux-Vives");
    expect(sanitizeStreetForSwissPost("3b, avenue de la Gare")).toBe("3b avenue de la Gare");
  });

  it("keeps street-comma-number (Rue des Maraîchers, 8)", () => {
    expect(sanitizeStreetForSwissPost("Rue des Maraîchers, 8")).toBe("Rue des Maraîchers 8");
  });

  it("does not glue door-code address2 onto street missing number", () => {
    expect(
      sanitizeStreetForSwissPost("Rue des Maraîchers, 8", "Door code 4523 , floor 4")
    ).toBe("Rue des Maraîchers 8");
  });

  it("still strips trailing marketplace notes after a real street", () => {
    expect(sanitizeStreetForSwissPost("Bahnhofstrasse 1, Dock A19")).toBe("Bahnhofstrasse 1");
  });
});

describe("buildSwissPostRecipient Ilia Rassanov / Galaxus 202397506", () => {
  it("street = Rue des Maraîchers 8; door code stays out of street", () => {
    const recipient = buildSwissPostRecipientFromGalaxusOrder({
      recipientName: "Ilia Rassanov",
      recipientAddress1: "Rue des Maraîchers, 8",
      recipientAddress2: "Door code 4523 , floor 4",
      recipientPostalCode: "1205",
      recipientCity: "Genève",
      recipientCountryCode: "CH",
      customerType: "private_customer",
      referencePerson: "Ilia Rassanov",
    });
    expect(recipient.street).toBe("Rue des Maraîchers 8");
    expect(recipient.street).not.toMatch(/door|floor|4523/i);
    expect(recipient.zip).toBe("1205");
    expect(recipient.city).toBe("Genève");
  });
});

describe("buildSwissPostRecipient", () => {
  it("keeps customer name when company set", () => {
    const recipient = buildSwissPostRecipient({
      company: "THE LAB CONCEPT",
      personName: "Jean Dupont",
      firstName: "Jean",
      lastName: "Dupont",
      address1: "Rue Example 1",
      postalCode: "1000",
      city: "Lausanne",
      countryCodeOrName: "CH",
    });
    expect(recipient.personallyAddressed).toBe(false);
    expect(recipient.name1).toBe("THE LAB CONCEPT");
    expect(recipient.name2).toBe("Jean Dupont");
  });
});

describe("access note inside address1 (Galaxus 216575896: Rue de la Navigation 21bis. Appt: 3.05)", () => {
  it("street stops at the house number; the apartment goes to name2", () => {
    const recipient = buildSwissPostRecipientFromGalaxusOrder({
      recipientName: "Ernestine Fontein / Raitsidis",
      recipientAddress1: "Rue de la Navigation 21bis. Appt: 3.05",
      recipientAddress2: null,
      recipientPostalCode: "1201",
      recipientCity: "Geneve",
      recipientCountryCode: "CH",
      customerName: "Ernestine Fontein / Raitsidis",
      customerType: "private_customer",
    });
    expect(recipient.street).toBe("Rue de la Navigation 21bis");
    expect(recipient.firstName).toBe("Ernestine");
    expect(recipient.name1).toBe("Fontein / Raitsidis");
    expect(recipient.name2).toBe("Appt 3.05");
  });

  it("splits floors and apartments in FR/DE forms, keeps plain streets whole", () => {
    expect(splitSwissPostStreetAccessNote("Bahnhofstrasse 4 3. Stock")).toEqual({ street: "Bahnhofstrasse 4", note: "3. Stock" });
    expect(splitSwissPostStreetAccessNote("Avenue de Morges 12A 2e étage")).toEqual({ street: "Avenue de Morges 12A", note: "2e étage" });
    expect(splitSwissPostStreetAccessNote("Rue X 10 c/o Famille Dupont")).toEqual({ street: "Rue X 10", note: "c/o Famille Dupont" });
    expect(splitSwissPostStreetAccessNote("11 rue Porte Neuve")).toEqual({ street: "11 rue Porte Neuve", note: null });
    expect(splitSwissPostStreetAccessNote("Chemin du Stock 5")).toEqual({ street: "Chemin du Stock 5", note: null });
    expect(splitSwissPostStreetAccessNote("Rue des Maraîchers, 8")).toEqual({ street: "Rue des Maraîchers, 8", note: null });
  });

  it("a c/o name written before the street goes to Name2, the street keeps its number", () => {
    expect(splitSwissPostStreetAccessNote("c/o Marie Exemple. rue du Lac 38bis")).toEqual({ street: "rue du Lac 38bis", note: "c/o Marie Exemple" });
    expect(splitSwissPostStreetAccessNote("C/O Famille Dupont, Bahnhofstrasse 4 3. Stock")).toEqual({ street: "Bahnhofstrasse 4", note: "C/O Famille Dupont 3. Stock" });
    expect(splitSwissPostStreetAccessNote("Rue X 10 c/o Famille Dupont")).toEqual({ street: "Rue X 10", note: "c/o Famille Dupont" });
  });

  it("drops punctuation left after the house number", () => {
    expect(sanitizeStreetForSwissPost("Rue des Finettes 10.")).toBe("Rue des Finettes 10");
    expect(sanitizeStreetForSwissPost("Rue de la Navigation 21bis. Appt: 3.05")).toBe("Rue de la Navigation 21bis");
  });
});
