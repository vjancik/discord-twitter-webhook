import he from 'he';

console.log(he.decode('&#39;'));
console.log(he.decode('The score is &lt;5 &amp; maybe &gt;3'));
