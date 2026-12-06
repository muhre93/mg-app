# Design – MG-app

Tema: Glas over havet – havblå bund med bløde bølgeformer, frostet glas ovenpå
Layout: Floating Dock (svævende glasmenu i bunden: Bil · Klima · Lad · Pris · Overblik), mobil-først, én hånd
Farver: baggrund gradient #0B4673 → #093A64 → #072E54 → #062648 med svage bølgeflader (#0E5384 / #041D40),
        glas rgba(255,255,255,.13) med kant rgba(255,255,255,.32), knapper rgba(255,255,255,.15) / kant .38,
        valgt knap hvid (.92) med mørk tekst #082A55, tekst #FFFFFF, dæmpet rgba(255,255,255,.80),
        succes #5EF0B0, advarsel #FFD25E, fejl #FF8C9A, stop-knap rgba(255,95,120,.82)
Fonte: brødtekst og overskrifter Plus Jakarta Sans, tal JetBrains Mono (tabular-nums)
Radius: 14px kort, 24px dock, 999px piller   Spacing-skala: 4/8/10/12/16/24
Ikonsæt: Tabler Icons (outline)
Signatur-greb: halvgennemsigtige glasflader (blur kun på dock, paneler og toast – ikke på kort, da det blinker ved faneskift); stort batteri-tal i mono som helt med glasbjælke;
               primærknapper i hvid perlemor med mørk tekst; aktiv fane som hvid pille i den svævende dock.

Regler:
- Hvid fyldt flade = valgt eller primær handling. Glas = alt andet. Én primærknap pr. skærm.
- Elpriser: grøn (billigste tredjedel), gul (middel), rød (dyreste tredjedel) i forhold til samme dag.
- Prognose-priser vises blegere end rigtige priser.
- Touch-mål mindst 44px, primære knapper 56px.
- Fejl og advarsler som glas-banner øverst, kommando-svar som hvid toast nederst.
- Bevægelse: bløde overgange (cubic-bezier(.22,1,.36,1)), tal der tæller op, paneler der glider op og kan trækkes ned.
- Respektér prefers-reduced-motion.
