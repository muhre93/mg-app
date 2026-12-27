# Design – MG-app

Tema: Nordlys – næsten sort natblå bund med langsomt bølgende nordlys (cyan og violet) bag frostet glas
Layout: Floating Dock (svævende glasmenu i bunden: Bil · Klima · Lad · Pris · Overblik), mobil-først, én hånd
Farver: baggrund #060A18 med to slørede lysfelter: cyan rgba(56,220,255,.42) øverst til venstre, violet rgba(160,112,255,.42) nederst til højre,
        glas rgba(255,255,255,.055) med kant rgba(255,255,255,.12), knapper rgba(255,255,255,.07) / kant .16,
        cyan #38DCFF, lys cyan #9BEFFF, violet #A070FF, nordlys-gradient #38DCFF → #A070FF,
        tekst #F4F7FF, dæmpet rgba(226,232,255,.78), mørk tekst på lyse flader #0A0E22,
        succes #4CF2B0, advarsel #FFC85A, fejl #FF7E9A
Fonte: brødtekst og overskrifter Plus Jakarta Sans, tal JetBrains Mono (tabular-nums)
Radius: 14px kort, 22px batteri-kort, 24px dock, 999px piller   Spacing-skala: 4/8/10/12/16/24
Ikonsæt: Tabler Icons (outline)
Signatur-greb: bevægelig lysende kant (roterende conic-gradient cyan → hvid → violet, maskeret til 1,5px kant)
               på det, der er vigtigt eller sker lige nu: batteri-kortet altid (hurtigere når bilen lader),
               opvarmningskortet når opvarmning kører, Easee-kortet når der lades.
               Primærknap i nordlys-gradient der langsomt glider. Aktiv fane = cyan glas-pille med glød.

Regler:
- Højst 2–3 lysende kanter på skærmen ad gangen. Alt andet er stille glas.
- Valgt knap/chip = cyan glas med cyan kant og svag glød. Én primærknap pr. skærm.
- Backdrop-blur kun på kort, fliser, batteri-kort, dock, paneler og toast. Animationer på faner og lister må kun bruge transform, aldrig opacity (opacity + blur gav farveblink ved faneskift).
- Baggrund: html bærer farven, body er gennemsigtig, så nordlys-lagene (body::before/::after, z-index -1) kan ses.
- Elpriser: grøn (billigste tredjedel), gul (middel), rød (dyreste tredjedel) i forhold til samme dag. Prognose-priser blegere.
- Touch-mål mindst 44px, primære knapper 56px.
- Fejl og advarsler som glas-banner øverst, kommando-svar som mørk glas-toast med cyan kant nederst.
- Respektér prefers-reduced-motion (slår nordlys-bevægelse og lysende kanter fra).

- Følg opladningen (#live): fuld skærm, stort batteri der fyldes nedefra i cyan → violet med bølge og lysende kant, kun mens der lades. Tre tal under: kWh, kroner, km. Tallene tæller videre mellem målingerne.
