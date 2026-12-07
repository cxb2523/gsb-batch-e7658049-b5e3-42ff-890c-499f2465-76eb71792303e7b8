const s = __game.voyage.home;
return s.planets.map((p, i) => `${i + 1} ${p.id} ${p.name} type=${p.type} r=${p.radius} landable=${p.landable} home=${!!p.home} rings=${!!p.rings} parent=${p.parent} pos=${p.pos.map(v=>Math.round(v)).join(',')} | ${p.blurb}`).join('\n') + '\nstar r=' + s.star.radius;
