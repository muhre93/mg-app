# Design – MG-app

Tema: Dark OLED / Cockpit
Layout: Bottom Navigation (Bil · Klima · Lad · Pris), mobil-først, én hånd
Farver: baggrund #09090B, kort #18181B, kant #27272A, tekst #F4F4F5, dæmpet #A1A1AA,
        accent #3D8BFF (lys, intens blå inspireret af bilens Soul Blue), accent-lys #6FA8FF,
        perlemor #DCE9FF, succes #34D399, advarsel #FBBF24, fejl #F87171
Fonte: overskrift og brødtekst Space Grotesk, tal JetBrains Mono (tabular-nums)
Radius: 14px kort, 10px små elementer, 12px ikonknapper   Spacing-skala: 4/8/10/12/16/24
Ikonsæt: Tabler Icons (outline)
Signatur-greb: perlemor-skær – en blød gradient fra blå mod lys perle (#2F7BF5 → #3D8BFF → #6FA8FF → #CFE0FF)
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
