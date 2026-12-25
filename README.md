# Eva Flights

**English** · [Português](README.pt-BR.md)

**A flight search that tells you how old each price is.**

Free flight APIs return cached fares without saying so clearly. You see a price, click, and it is gone. Eva Flights merges several free sources into one list, labels every fare with its age, and lets you check one against Google Flights before you trust it.

[**Try the merge in your browser**](https://balchuna.github.io/eva/?lang=en) · [Watch the 45-second demo](https://balchuna.github.io/assets/eva-demo.mp4) · [Architecture](#how-it-works) · [Decisions](#decisions)

```bash
npm install
npm run demo      # fictional fares, no API key, no network calls
```

Then open http://localhost:5173. Needs Node 22.22, 24.15, or 26 and newer.

[![Interactive merge: fictional fares from four queries linked to one final list](docs/img/juncao.png)](https://balchuna.github.io/eva/?lang=en)

![Search results in demo mode, with fictional fares](docs/img/demo-busca.png)

## What it does

- Searches several sources at once, removes duplicate flights, and filters by stops, time and airline.
- Shows the cheapest fare for each day of a month with a single API call.
- Watches a route and raises a Windows notification when it reaches your target price.
- Records prices by time of day, so "flights are cheaper at night" can be measured instead of repeated.

The interface is in Portuguese.

## How it works

```mermaid
flowchart LR
    subgraph sources["Providers"]
        tp["Travelpayouts<br/>cached fares"]
        sky["Sky-Scrapper<br/>optional"]
        ff["fast-flights<br/>off by default"]
        serp["SerpAPI<br/>price check only"]
    end
    tp --> norm["One normaliser per provider<br/>same offer format"]
    sky --> norm
    ff --> norm
    norm --> merge["Deduplicate and sort"]
    merge --> api["Express API<br/>cache and monthly quota lock"]
    serp --> api
    api <--> data[("JSON files")]
    api --> ui["React + Vite"]
```

## Decisions

**One source failing is a warning, not an error.** Each provider has its own error handling and timeout. The search only fails when all of them do. A result with a failed source is cached for 5 minutes instead of 3 hours, so an outage does not stick around.

**Quota is checked before the call.** The free plans allow about 100 calls a month. A Sky-Scrapper search costs 3, so it only starts if all 3 fit.

**Migrating off a dead API.** The first version used Amadeus Self-Service, which was shut down in July 2026. I moved to the Travelpayouts data API: a free token and a whole month in one call, at the cost of cached fares instead of live quotes. The age labels exist because of that trade.

**Local files that survive a crash.** Writes go to a temporary file and then replace the original. If a JSON file is corrupted, it is set aside under another name, never overwritten with an empty one.

**Dependencies are part of the product.** An audit showed 19 vulnerable packages, 3 of them critical, mostly pulled in by one optional scraper. That scraper is now a manual install and the rest was upgraded. The audit is clean, and CI fails if a high-severity issue appears in production dependencies.

## Tests

```bash
npm test
npm run build
```

Tests use `node:test` and block every call that leaves the machine. CI runs them on Linux (Node 22 and 24) and Windows (Node 24), along with the build.

## With real data

Copy `.env.example` to `.env`, add a free [Travelpayouts](https://www.travelpayouts.com) token and run `npm run dev`. The other sources are optional and described in the [Portuguese README](README.pt-BR.md#com-dados-reais).

## Limits

- There was no official free API for live fares when I looked, in July 2026. Most prices are cached and may be gone.
- Round trips often come back empty from the cache. Empty does not mean there are no flights.
- The main endpoint does not say when it saw a price, so those fares show "unknown age".
- Alerts only run while the server is open, and notifications were only tested on Windows.
- With no login, the server listens on `127.0.0.1` only.

## Built with

Node.js, Express, React, Vite, `node:test`, GitHub Actions. Built with AI assistance.

[MIT](LICENSE). Not affiliated with Travelpayouts, Aviasales, Google Flights, SerpAPI, RapidAPI or Skyscanner.
