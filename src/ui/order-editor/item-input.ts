import type {ItemInput} from './session.js';

export function emptyOrderItem():ItemInput{
 return {lineId:crypto.randomUUID(),kind:'bouquet',title:'',description:'',quantity:'',price:'',postcard:'none',postcardText:''};
}
