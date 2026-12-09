const mongoose = require('mongoose');

const HoldingSchema = new mongoose.Schema({
    portfolio_id:{type:mongoose.Schema.Types.ObjectId, ref:'Portfolio', required:true},
    symbol:{type:String, required:true, uppercase:true, trim:true},
    name:{type:String, required:true, trim:true},
    shares:{type:Number, required:true, min:0},
    average_price:{type:Number, required:true, min:0},
    sector:{type:String, trim:true},
    logo_url:{type:String, default:''},

}, {
    timestamps:true,
    // market_value was stored but never kept up to date; older documents may still hold it.
    // Live values come from services/portfolio.valuation.js.
    toJSON:{transform:(doc, ret) => { delete ret.market_value; return ret; }},
    toObject:{transform:(doc, ret) => { delete ret.market_value; return ret; }},
});

HoldingSchema.index({portfolio_id:1, symbol:1}, {unique:true});

const HoldingModel = mongoose.model('Holding', HoldingSchema);     

module.exports = HoldingModel; 