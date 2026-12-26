import "dotenv/config";

// The GOAT cost model reads the dollar of the day on the network: a fixed one here.
process.env.GOAT_USD_CHF ??= "0.8";
