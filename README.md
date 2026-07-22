# HoodIQ 2.1

Robinhood Chain token research dashboard focused on transparent public evidence.

## Included

- Contract-address scanner using Robinhood Chain RPC and Blockscout
- DexScreener chart and market metrics when indexed
- HoodScore with evidence coverage and plain-English deductions
- Verified-source checks for mint, blacklist, pause, fee, ownership, and proxy patterns
- Holder concentration, recent transfers, launch radar, trending/gainers/losers/activity boards
- Configurable honeypot simulation and wallet-cluster provider endpoints
- Two-token comparison
- Responsive screenshot-style Robo Hood dashboard

## Run

```bash
npm start
```

Open `http://localhost:3000`.

## Environment

Copy `.env.example` values into your host configuration. Provider-backed checks remain **Unknown** until compatible Robinhood Chain providers are configured. HoodIQ never converts missing evidence into a safety pass.

## Validation

```bash
npm run check
```

The project targets Node 20–22 and is ready for Render through `render.yaml`.


## v2.2 search behavior
Search accepts any coin name, symbol, token address, or pair indexed by DexScreener. The highest-liquidity match opens inside HoodIQ with the full embedded DexScreener chart and information panel. Deep HoodIQ contract checks remain Robinhood Chain-only; other chains clearly show market-data-only mode. DexScreener's public API does not expose its third-party honeypot verdict, so HoodIQ links to the DexScreener security page rather than fabricating or scraping it.
