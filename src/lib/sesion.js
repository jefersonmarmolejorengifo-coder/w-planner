// Control único de «¿sigue la misma sesión?» para acciones con varios pasos: lo que empezó
// una persona no puede seguir escribiendo con la sesión de quien entró después.
//
//   const sigue = tomarSesion();   // al empezar, antes del primer await
//   await paso1();
//   if (!sigue()) return;          // antes de cada escritura posterior
//
// Va por sesión y no por montaje: cerrar una ventana o cambiar de pestaña con la misma
// cuenta desmonta el componente, pero no debe dejar su guardado a medias.
let turno = 0;

// Lo llama App en cuanto quien estaba dentro sale o cambia.
export const terminarSesion = () => { turno += 1; };

export const tomarSesion = () => {
  const mio = turno;
  return () => mio === turno;
};
