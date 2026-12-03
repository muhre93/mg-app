# Design – MG-app

Tema: Natblå (frisk) – dyb blå i familie med bilens Soul Blue
Layout: Bottom Navigation (Bil · Klima · Lad · Pris), mobil-først, én hånd
Farver: baggrund #0C1A38 med blå lysglød øverst (#2457B8), kort #14285A, kant #2B4A8E, tekst #F3F8FF, dæmpet #B3C6EA,
        knap #1C3874 / kant #3A62B0, valgt knap #2D5BB8 / kant #9CCBFF, accent #4C9BFF, accent-lys #9CCBFF,
        perlemor #EEF5FF, succes #3DDC97, advarsel #FFC53D, fejl #FF7A7A
Fonte: overskrift og brødtekst Space Grotesk, tal JetBrains Mono (tabular-nums)
Radius: 14px kort, 10px små elementer, 12px ikonknapper   Spacing-skala: 4/8/10/12/16/24
Ikonsæt: Tabler Icons (outline)
Signatur-greb: primærknapper i lys perlemor-blå med mørk tekst (#07142C) og blød blå skygge; perlemor-skær – en blød gradient fra blå mod lys perle (#2F7BF5 → #3D8BFF → #6FA8FF → #CFE0FF)
               på batteriringen og primærknapper. Store tal i mono som helte (batteri %, temperatur, pris).

Regler:
- Accent (og perlemor-skær) kun på primærknap, aktiv fane, batteriring og billige timer – ikke overalt.
- Én primærknap pr. skærm.
- Touch-mål mindst 44px, primære knapper 48px.
- Fejl og advarsler som banner øverst, kommando-svar som toast nederst ("Sendt til bilen…" → "Udført").
- Elpriser: grøn (billigste tredjedel), gul (middel), rød (dyreste tredjedel) i forhold til samme dag; #34D399 / #FBBF24 / #F87171.
- Prognose-priser vises blegere, så de aldrig forveksles med rigtige priser.
- Bevægelse: bløde overgange (cubic-bezier(.22,1,.36,1)), fjedrende små elementer, tal der tæller op, bil set oppefra med døre/ruder der bevæger sig.
- Paneler glider op nedefra og kan trækkes ned for at lukke.
- Ingen tabeller – mikrokort og fliser.
- Respektér prefers-reduced-motion.
